export const desktopIpc = {
  openFile: 'alto:desktop:open-file',
  openSettings: 'alto:desktop:open-settings',
  storageLoad: 'alto:desktop:storage:load',
  storageSetItem: 'alto:desktop:storage:set-item',
  storageRemoveItem: 'alto:desktop:storage:remove-item',
  storageClear: 'alto:desktop:storage:clear',
  storageSync: 'alto:desktop:storage:sync',
} as const

export interface DesktopStorageBridge {
  load(): Promise<Record<string, string>>
  setItem(key: string, value: string): Promise<void>
  removeItem(key: string): Promise<void>
  clear(): Promise<void>
  sync(entries: Record<string, string>): Promise<void>
}
