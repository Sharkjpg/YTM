import { dialog, ipcMain } from 'electron'
import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron'
import { statSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { execInPage } from '../../main/page-injector'
import { isTrustedRendererUrl } from '../../main/windows/window-manager'
import { IPC } from '../../shared/constants'
import { listeningCsv } from '../../shared/listening-csv'
import { parseHistoryLines, serializePlay } from '../../shared/listening'
import { computeRecap, parseRangeRequest } from '../../shared/recap'
import { parseTakeoutHistory } from '../../shared/takeout'
import type { ImportOutcome } from '../../shared/types'
import { parsePageAction } from '../enhancements/actions'
import type { PluginDefinition } from '../types'
import { PlayCounter } from './counter'
import { PlayStore } from './store'

/** A Takeout watch history of many years is tens of MB; anything beyond this is not one. */
const MAX_TAKEOUT_BYTES = 300 * 1024 * 1024
const TOP_N = 20

export const listeningStatsPlugin: PluginDefinition = {
  id: 'listening-stats',
  name: 'Listening Stats & Recap',
  description:
    'Keeps a private log of what you listen to on this PC (a play counts after 30 s, or half of a very short track; skips do not) and turns it into an on-demand Recap: top songs, artists and albums, listening time, busiest day / hour and streaks. You can also import your old YouTube Music history from Google Takeout. Nothing leaves this PC, and nothing runs until you open the Recap.',
  defaultEnabled: true,
  deferStart: true,
  defaults: { estimateImported: true },
  fields: [
    {
      type: 'boolean',
      key: 'estimateImported',
      label: 'Estimate minutes for imported history',
      description:
        "Takeout does not say how long a song was played. When on, each imported play counts as the track's length (or about 3.5 min) and is always labelled \"estimated\". Live plays are exact either way."
    },
    { type: 'action', key: 'openRecap', label: 'Open Recap', actionId: 'open-recap' },
    {
      type: 'action',
      key: 'import',
      label: 'Import Takeout History…',
      actionId: 'import-takeout',
      description: 'Pick Takeout/YouTube and YouTube Music/history/watch-history.json (JSON format). Re-importing is safe: plays already in the log are never counted twice.'
    },
    { type: 'action', key: 'clear', label: 'Delete listening history…', actionId: 'clear-history', description: 'Removes the local log (live and imported plays). Cannot be undone.' }
  ],

  start(ctx) {
    const { windows, store: playerStore } = ctx.services
    const history = new PlayStore(join(ctx.services.userDataPath, 'listening-history.jsonl'))
    let sessionPlays = 0
    let lastMessage = ''

    const refreshStatus = (): void =>
      ctx.setStatus({ state: `Tracking listens on this PC (${sessionPlays} counted this session)`, ...(lastMessage ? { lastImport: lastMessage } : {}) })

    const counter = new PlayCounter((play) => {
      try {
        history.append(play)
        sessionPlays++
        refreshStatus()
      } catch (err) {
        ctx.log('could not save a listen', err instanceof Error ? err.message : err)
      }
    })
    // Event driven: the player-state store pushes changes; there is no timer, no polling and nothing to throttle.
    const unsubscribe = playerStore.onChange(({ state }) => counter.update(state))

    let importing = false
    const importTakeout = async (): Promise<ImportOutcome> => {
      if (importing) return { ok: false, message: 'An import is already running.' }
      importing = true
      try {
        const parent = windows.mainWindow ?? undefined
        const options = {
          title: 'Import Google Takeout history',
          message: 'Pick watch-history.json (Takeout/YouTube and YouTube Music/history/)',
          properties: ['openFile' as const],
          filters: [{ name: 'Takeout watch history (JSON)', extensions: ['json'] }]
        }
        const picked = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
        const path = picked.filePaths[0]
        if (picked.canceled || !path) return { ok: false, message: 'Import cancelled.' }
        if (statSync(path).size > MAX_TAKEOUT_BYTES) return { ok: false, message: 'That file is too large to be a watch history.' }
        const parsed = parseTakeoutHistory(await readFile(path, 'utf8'))
        if (!parsed.ok) return { ok: false, message: parsed.error }
        if (parsed.music === 0) {
          return {
            ok: false,
            message: `No YouTube Music entries found (the file has ${parsed.total} entries, all regular YouTube videos). Make sure the Takeout export includes YouTube Music.`
          }
        }
        const { added, duplicates } = await history.importPlays(parsed.plays)
        const notes = [
          `${duplicates} already in your history`,
          parsed.skippedNotMusic ? `${parsed.skippedNotMusic} regular YouTube videos ignored` : '',
          parsed.skippedInvalid ? `${parsed.skippedInvalid} unusable entries skipped` : ''
        ]
          .filter(Boolean)
          .join(', ')
        return {
          ok: true,
          message: `Imported ${added.toLocaleString()} plays${notes ? ` (${notes})` : ''}. Takeout has no listening duration, so minutes for imported plays are estimated and labelled as such.`
        }
      } catch (err) {
        return { ok: false, message: `Import failed: ${err instanceof Error ? err.message : 'unknown error'}` }
      } finally {
        importing = false
      }
    }

    const clearHistory = async (): Promise<void> => {
      const parent = windows.mainWindow ?? undefined
      const options = {
        type: 'warning' as const,
        buttons: ['Delete history', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        title: 'Delete listening history',
        message: 'Delete all recorded listening history?',
        detail: 'This removes every live and imported play stored on this PC. It cannot be undone.'
      }
      const { response } = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options)
      if (response !== 0) return
      counter.flush()
      history.clear()
      sessionPlays = 0
      lastMessage = 'History deleted'
      refreshStatus()
    }

    // Saves the history as CSV where the user chooses; it only reads the statistics.
    const exportCsv = async (): Promise<void> => {
      const options = { title: 'Export listening history', defaultPath: 'listening-history.csv', filters: [{ name: 'CSV', extensions: ['csv'] }] }
      try {
        const picked = windows.mainWindow ? await dialog.showSaveDialog(windows.mainWindow, options) : await dialog.showSaveDialog(options) // modal if there is a window
        // Stop here unless the user confirmed a destination in the save dialog.
        if (picked.canceled || !picked.filePath) return // cancelled or no path: read and write nothing
        // Taken before the read, so a listen that ends while the file is being read is not missed ...
        const live = counter.pending()
        // Round-trip it through the stored line format, so this row gets the same text cleanup and limits as saved ones.
        const [pending] = live ? parseHistoryLines(serializePlay(live)) : []
        const plays = await history.readAll()
        const unsaved = pending && !plays.some((p) => p.videoId === pending.videoId && p.playedAt === pending.playedAt) // ... or doubled
        await writeFile(picked.filePath, listeningCsv(unsaved ? [...plays, pending] : plays), 'utf8')
        lastMessage = 'Listening history exported'
      // A failed read or write is logged and shown in the plugin status instead of rejecting the command.
      } catch (err) {
        ctx.log('could not export the listening history', err instanceof Error ? err.message : err)
        lastMessage = 'Export failed: the CSV file could not be saved'
      }
      refreshStatus() // shows success or failure in the plugin status
    }

    ctx.onAction(async (actionId) => {
      if (actionId === 'open-recap') windows.openRecap()
      else if (actionId === 'import-takeout') {
        const outcome = await importTakeout()
        lastMessage = outcome.message
        refreshStatus()
      } else if (actionId === 'clear-history') await clearHistory()
    })

    ctx.registerCommands([
      // Palette entry that opens the Listening Recap window.
      { id: 'recap:open', title: 'Open Listening Recap', group: 'App', keywords: 'stats statistics wrapped top songs artists minutes history', run: () => windows.openRecap() },
      { id: 'listening:export', title: 'Export listening history', group: 'App', keywords: 'csv spreadsheet excel save stats', run: exportCsv } // palette entry for the export above
    ])

    // ---- the Recap window (and only it) may query the history or start an import
    const fromRecap = (e: IpcMainEvent | IpcMainInvokeEvent): boolean =>
      windows.isRecapSender(e.sender) && e.senderFrame === e.sender.mainFrame && isTrustedRendererUrl(e.senderFrame?.url ?? '')
    ipcMain.handle(IPC.recapQuery, async (e, range) => {
      if (!fromRecap(e)) throw new Error('Untrusted sender')
      const plays = await history.readAll()
      return computeRecap(plays, parseRangeRequest(range), { estimateImported: ctx.settings.get().estimateImported !== false, topN: TOP_N })
    })
    ipcMain.handle(IPC.recapImport, async (e) => {
      if (!fromRecap(e)) throw new Error('Untrusted sender')
      return importTakeout()
    })
    const onClose = (e: IpcMainEvent): void => {
      if (fromRecap(e)) windows.closeRecap()
    }
    ipcMain.on(IPC.recapClose, onClose)

    // The Recap button injected into the Library page asks by name; only the music view's main frame is believed.
    const onPageAction = (e: IpcMainEvent, value: unknown): void => {
      const wc = windows.ytmContents()
      if (!wc || e.sender !== wc || e.senderFrame !== wc.mainFrame) return
      if (parsePageAction(value) === 'recap') windows.toggleRecap()
    }
    ipcMain.on(IPC.ytmAction, onPageAction)

    const setPageButtons = (on: boolean): void => {
      const wc = windows.ytmContents()
      if (wc) execInPage(wc, `window.__ytmdLibrary && window.__ytmdLibrary.setConfig({ recap: ${on} });`)
    }
    setPageButtons(true)
    refreshStatus()

    return () => {
      unsubscribe()
      counter.flush() // a listen in progress is saved when the plugin stops or the app quits
      ipcMain.removeHandler(IPC.recapQuery)
      ipcMain.removeHandler(IPC.recapImport)
      ipcMain.removeListener(IPC.recapClose, onClose)
      ipcMain.removeListener(IPC.ytmAction, onPageAction)
      windows.closeRecap()
      setPageButtons(false)
    }
  }
}
