/** Only the visible application renderer is observed by the session logger. */
export function shouldLogElectronSessionRequest(
  webContentsId: number | undefined,
  mainWebContentsId: number | undefined,
): boolean {
  return webContentsId !== undefined
    && mainWebContentsId !== undefined
    && webContentsId === mainWebContentsId
}
