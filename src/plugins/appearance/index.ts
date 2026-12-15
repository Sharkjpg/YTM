import { dialog, nativeImage, net, shell } from 'electron'
import type { WebContents } from 'electron'
import { closeSync, copyFileSync, mkdirSync, openSync, readSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { basename, extname } from 'node:path'
import { setRendererVars } from '../../main/appearance-state'
import { execInPage, whenYtmReady } from '../../main/page-injector'
import { backgroundsDir } from '../../main/security/protocols'
import { assetUrlFor, resolveInside, sanitizeFileName, sanitizeImageUrl } from '../../main/security/validators'
import {
  APPEARANCE_DEFAULTS,
  buildBaseCss,
  buildVars,
  THEMES,
  buildFlags,
  classifyGuideEntry,
  resolveTheme,
  sanitizeAppearance,
  toRendererVars
} from '../../shared/themes'
import type { AmbientColors, AppearanceSettings } from '../../shared/themes'
import type { PluginDefinition } from '../types'
import { EXTENSION_FOR, MAX_BACKGROUNDS_TOTAL_BYTES, MAX_BACKGROUND_BYTES, MAX_STORED_BACKGROUNDS, sniffImageType } from './images'
import { themeBridge } from './inject'
import { ambientFromBitmap } from './palette'

/** The palette is read from a 32x32 bitmap: ask Google's image CDN for a small thumbnail instead of the full cover. */
export function smallArtworkUrl(url: string): string {
  try {
    if (!/(^|\.)(googleusercontent\.com|ggpht\.com)$/.test(new URL(url).hostname)) return url
  } catch {
    return url
  }
  return url.replace(/=(?:w\d+-h\d+|s\d+)[^?]*$/, '=w64-h64-l90-rj')
}

/** Downloads the artwork and returns its dominant colors (null on any failure). */
async function computeAmbient(url: string): Promise<AmbientColors | null> {
  const safe = sanitizeImageUrl(url)
  if (!safe) return null
  try {
    const res = await net.fetch(smallArtworkUrl(safe), { signal: AbortSignal.timeout(5000) })
    if (!res.ok || Number(res.headers.get('content-length') ?? 0) > 8_000_000) return null
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > 8_000_000) return null
    const img = nativeImage.createFromBuffer(buf)
    if (img.isEmpty()) return null
    const small = img.resize({ width: 32, height: 32, quality: 'good' })
    const { width, height } = small.getSize()
    return ambientFromBitmap(small.toBitmap(), width, height, 'bgra')
  } catch {
    return null
  }
}

export const appearancePlugin: PluginDefinition = {
  id: 'appearance',
  name: 'Appearance & Themes',
  description: 'Curated themes, dynamic album colors, custom backgrounds and a CSS editor. Open the Appearance tab to edit.',
  defaultEnabled: true,
  defaults: { ...APPEARANCE_DEFAULTS },
  fields: [],
  sanitizePatch(patch) {
    // Stored values are already clean, so nothing unsafe is ever persisted or round-tripped.
    const out = { ...patch }
    if ('imageFile' in out) out.imageFile = sanitizeAppearance({ imageFile: out.imageFile }).imageFile
    if ('customCss' in out) out.customCss = sanitizeAppearance({ customCss: out.customCss }).customCss
    return out
  },

  start(ctx) {
    const { windows, store, userDataPath } = ctx.services
    const dir = backgroundsDir(userDataPath)
    mkdirSync(dir, { recursive: true })

    let baseKey: string | null = null
    let customKey: string | null = null
    let customText = '' // the CSS behind customKey: an unchanged text is never removed and re-inserted
    let cssChain: Promise<void> = Promise.resolve() // insert/remove run one after another (no stray overlapping copies)
    let stopped = false
    let bridgeIn: WebContents | null = null // the page that already has the theme script (reset on every page load)
    let ambient: AmbientColors | null = null
    let lastArt = ''
    const cache = new Map<string, AmbientColors | null>()

    const settings = (): AppearanceSettings => sanitizeAppearance(ctx.settings.get())

    const imageUrl = (s: AppearanceSettings): string => {
      if (s.background === 'album') return sanitizeImageUrl(store.getState().artworkUrl)
      if (s.background === 'image' && s.imageFile) return assetUrlFor(s.imageFile)
      return ''
    }

    const pushVars = (wc: WebContents): void => {
      const s = settings()
      const vars = buildVars(s, ambient)
      const calls = `window.__ytmdTheme.set(${JSON.stringify(vars)}); window.__ytmdTheme.setFlags(${JSON.stringify(buildFlags(s))}); window.__ytmdTheme.setImage(${JSON.stringify(imageUrl(s))});`
      if (bridgeIn === wc && !wc.isDestroyed()) {
        // The script is already in the page: send only the values (falls back to the full script if it went missing).
        wc.executeJavaScript(`(() => { if (!window.__ytmdTheme) return false; ${calls} return true })()`, true)
          .then((ok: unknown) => {
            if (ok !== true && !stopped && bridgeIn === wc) {
              bridgeIn = null
              pushVars(wc)
            }
          })
          .catch(() => undefined)
        return
      }
      bridgeIn = wc
      execInPage(wc, `(${themeBridge.toString()})(${classifyGuideEntry.toString()}); ${calls}`)
    }

    const applyCustomCss = (wc: WebContents): Promise<void> => {
      cssChain = cssChain.then(async () => {
        if (stopped || wc.isDestroyed()) return
        const css = settings().customCss.trim()
        if (customKey && css === customText) return
        if (customKey) await wc.removeInsertedCSS(customKey).catch(() => undefined)
        customKey = null
        customText = ''
        if (!css || stopped) return
        customKey = await wc.insertCSS(css, { cssOrigin: 'user' }).catch(() => null)
        if (customKey) customText = css
      })
      return cssChain
    }

    const applyRenderers = (): void => {
      setRendererVars(toRendererVars(buildVars(settings(), ambient)), windows)
    }

    const applyAll = (): void => {
      applyRenderers()
      const wc = windows.ytmContents()
      if (!wc) return
      pushVars(wc)
      void applyCustomCss(wc)
    }

    const refreshAmbient = async (): Promise<void> => {
      if (!resolveTheme(settings()).ambient) return
      const art = store.getState().artworkUrl
      if (!art || art === lastArt) return
      lastArt = art
      let colors = cache.get(art)
      if (colors === undefined) {
        colors = await computeAmbient(art)
        cache.set(art, colors)
        if (cache.size > 30) cache.delete(cache.keys().next().value as string)
      }
      if (art !== lastArt) return // a newer track already took over
      ambient = colors ?? ambient
      // New colors change variables only: the custom CSS stays as it is.
      applyRenderers()
      const wc = windows.ytmContents()
      if (wc) pushVars(wc)
    }

    const stopReady = whenYtmReady(windows, (wc) => {
      // Inserted CSS and the page script die with each full page load; re-apply everything.
      baseKey = null
      bridgeIn = null
      cssChain = cssChain.then(() => {
        customKey = null
        customText = ''
      })
      void wc.insertCSS(buildBaseCss(), { cssOrigin: 'user' }).then((key) => {
        baseKey = key
        pushVars(wc)
        void applyCustomCss(wc)
      })
    })

    const unsubscribe = store.onChange(({ changed }) => {
      if (changed.includes('artworkUrl')) {
        const s = settings()
        if (s.background === 'album') {
          const wc = windows.ytmContents()
          if (wc) pushVars(wc)
        }
        void refreshAmbient()
      }
    })

    applyRenderers()
    void refreshAmbient()

    ctx.registerCommands([
      ...THEMES.map((t) => ({
        id: `appearance:theme:${t.id}`,
        group: 'Theme',
        title: `Theme: ${t.name}`,
        keywords: 'appearance color look',
        run: () => ctx.settings.set({ theme: t.id, mode: 'custom' })
      })),
      { id: 'appearance:mode:album', group: 'Theme', title: 'Theme mode: Dynamic album color', keywords: 'appearance cover art ambient', run: () => ctx.settings.set({ mode: 'album' }) },
      { id: 'appearance:mode:oled', group: 'Theme', title: 'Theme mode: Pure OLED black', keywords: 'appearance dark amoled', run: () => ctx.settings.set({ mode: 'oled' }) },
      { id: 'appearance:mode:classic', group: 'Theme', title: 'Theme mode: Classic YTM dark', keywords: 'appearance default youtube', run: () => ctx.settings.set({ mode: 'classic' }) },
      { id: 'appearance:bar:glass', group: 'Theme', title: 'Player bar: floating glass', keywords: 'appearance', run: () => ctx.settings.set({ playerBar: 'glass' }) },
      { id: 'appearance:bar:docked', group: 'Theme', title: 'Player bar: docked', keywords: 'appearance', run: () => ctx.settings.set({ playerBar: 'docked' }) },
      { id: 'appearance:bg:theme', group: 'Theme', title: 'Background: theme default', keywords: 'wallpaper', run: () => ctx.settings.set({ background: 'theme' }) },
      { id: 'appearance:bg:gradient', group: 'Theme', title: 'Background: animated gradient', keywords: 'wallpaper aurora', run: () => ctx.settings.set({ background: 'gradient' }) },
      { id: 'appearance:bg:album', group: 'Theme', title: 'Background: blurred album art', keywords: 'wallpaper cover', run: () => ctx.settings.set({ background: 'album' }) },
      { id: 'appearance:reset', group: 'Theme', title: 'Appearance: reset to defaults', keywords: 'theme', run: () => ctx.settings.set({ ...APPEARANCE_DEFAULTS }) }
    ])

    let previous = settings()
    ctx.settings.onChange(() => {
      const next = settings()
      if (next.theme !== previous.theme || next.mode !== previous.mode) lastArt = '' // force a palette pass for the new theme
      previous = next
      applyAll()
      void refreshAmbient()
    })

    // ---- background image management (copy into userData/backgrounds, sniff, prune)
    /** Newest first; drops files beyond the count cap, then the oldest until the folder fits the size cap. `keep` always stays. */
    const pruneOld = (keep: string): void => {
      try {
        const files = readdirSync(dir)
          .map((name) => {
            const p = resolveInside(dir, name)
            const st = p ? statSync(p) : null
            return { name, p, mtime: st?.mtimeMs ?? 0, size: st?.size ?? 0 }
          })
          .sort((x, y) => y.mtime - x.mtime)
        let total = 0
        files.forEach((f, i) => {
          total += f.size
          const overCount = i >= MAX_STORED_BACKGROUNDS
          const overSize = total > MAX_BACKGROUNDS_TOTAL_BYTES
          if (f.name === keep || !f.p || !(overCount || overSize)) return
          unlinkSync(f.p)
          total -= f.size
        })
      } catch (err) {
        ctx.log('prune failed', err)
      }
    }
    pruneOld(settings().imageFile || '') // startup: bring an over-full folder back under its caps

    const chooseImage = async (): Promise<void> => {
      const options = {
        title: 'Choose a background image or GIF',
        properties: ['openFile' as const],
        filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif'] }]
      }
      const parent = windows.mainWindow
      const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
      const source = result.filePaths[0]
      if (result.canceled || !source) return

      const fail = (message: string): void => void dialog.showMessageBox({ type: 'error', title: 'Background not applied', message })
      let type
      try {
        const st = statSync(source)
        if (!st.isFile() || st.size > MAX_BACKGROUND_BYTES) return fail('That file is too large (limit 25 MB).')
        const head = Buffer.alloc(32)
        const fd = openSync(source, 'r')
        try {
          readSync(fd, head, 0, 32, 0)
        } finally {
          closeSync(fd)
        }
        type = sniffImageType(head)
      } catch {
        return fail('Could not read that file.')
      }
      if (!type) return fail('That file is not a supported image (PNG, JPEG, GIF, WebP or AVIF).')

      const stem = sanitizeFileName(basename(source, extname(source))) || 'background'
      const name = `${Date.now().toString(36)}-${stem.slice(0, 60)}${EXTENSION_FOR[type]}`
      const dest = resolveInside(dir, name)
      if (!dest) return fail('Invalid file name.')
      copyFileSync(source, dest)
      pruneOld(name)
      ctx.settings.set({ imageFile: name, background: 'image' })
    }

    const removeImage = (): void => {
      const { imageFile, background } = settings()
      const p = imageFile ? resolveInside(dir, imageFile) : null
      if (p) {
        try {
          unlinkSync(p)
        } catch {
          /* already gone */
        }
      }
      ctx.settings.set({ imageFile: '', ...(background === 'image' ? { background: 'theme' } : {}) })
    }

    ctx.onAction(async (actionId) => {
      if (actionId === 'choose-image') await chooseImage()
      else if (actionId === 'remove-image') removeImage()
      else if (actionId === 'open-folder') await shell.openPath(dir)
      else if (actionId === 'reset') ctx.settings.set({ ...APPEARANCE_DEFAULTS })
    })

    return async () => {
      stopped = true
      stopReady()
      unsubscribe()
      setRendererVars({}, windows)
      await cssChain
      const wc = windows.ytmContents()
      if (wc && !wc.isDestroyed()) {
        if (baseKey) await wc.removeInsertedCSS(baseKey).catch(() => undefined)
        if (customKey) await wc.removeInsertedCSS(customKey).catch(() => undefined)
        execInPage(wc, 'window.__ytmdTheme && window.__ytmdTheme.destroy()')
      }
    }
  }
}
