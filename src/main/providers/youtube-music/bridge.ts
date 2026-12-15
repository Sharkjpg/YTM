import { ipcMain } from 'electron'
import type { WebContents } from 'electron'
import { IPC } from '../../../shared/constants'
import type { BridgeCommand, PageSnapshot } from '../../../shared/types'
import { sanitizeProgress, sanitizeSnapshot } from '../../security/validators'
import { isYtmUrl } from '../../session/navigation-guard'
import type { PageBridge } from '../types'

/** PageBridge backed by the YTM WebContentsView (executes in the page's main world). */
export class WebContentsBridge implements PageBridge {
  constructor(private readonly getContents: () => WebContents | null) {}

  async exec(command: BridgeCommand): Promise<PageSnapshot | null> {
    const wc = this.getContents()
    if (!wc || wc.isDestroyed() || wc.isLoading()) return null
    try {
      // userGesture=true so play() is never blocked by autoplay policy.
      const result = await wc.executeJavaScript(
        `window.__ytmd ? window.__ytmd.exec(${JSON.stringify(command)}) : null`,
        true
      )
      return sanitizeSnapshot(result)
    } catch (err) {
      console.warn('[ytm-bridge] exec failed', command.type, err)
      return null
    }
  }
}

/** Tracks whether a text field in the YouTube page is focused (used to keep hotkeys out of search boxes). */
export function attachEditingRelay(getContents: () => WebContents | null, onChange: (editing: boolean) => void): () => void {
  const handler = (event: Electron.IpcMainEvent, value: unknown): void => {
    const wc = getContents()
    if (!wc || event.sender !== wc || event.senderFrame !== wc.mainFrame || typeof value !== 'boolean') return
    onChange(value)
  }
  ipcMain.on(IPC.ytmEditing, handler)
  return () => ipcMain.removeListener(IPC.ytmEditing, handler)
}

/**
 * Forwards snapshots pushed by the in-page bridge (via the isolated preload) to `onSnapshot`, and its position-only
 * messages (`{ t }`, sent for timeupdate) to `onProgress`.
 */
export function attachStateRelay(
  getContents: () => WebContents | null,
  onSnapshot: (snapshot: PageSnapshot) => void,
  onProgress?: (currentTime: number) => void
): () => void {
  const handler = (event: Electron.IpcMainEvent, json: unknown): void => {
    const wc = getContents()
    if (!wc || event.sender !== wc || typeof json !== 'string' || json.length > 20_000) return
    if (event.senderFrame !== wc.mainFrame || !isYtmUrl(event.senderFrame?.url ?? '')) return
    try {
      const data: unknown = JSON.parse(json)
      const progress = sanitizeProgress(data)
      if (progress !== null) {
        onProgress?.(progress)
        return
      }
      const snapshot = sanitizeSnapshot(data)
      if (snapshot) onSnapshot(snapshot)
    } catch (err) {
      console.warn('[ytm-bridge] bad snapshot', err)
    }
  }
  ipcMain.on(IPC.ytmState, handler)
  return () => ipcMain.removeListener(IPC.ytmState, handler)
}
