/**
 * Hands [blob] to the browser as a file named [fileName]: an object URL on a temporary link, freed
 * once the click has started the download. The data never leaves the page in a URL of its own.
 */
export function saveFile(blob: Blob, fileName: string): void {
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = fileName
    link.rel = 'noopener'
    document.body.appendChild(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 0)
}

/** The export's file name, as the proxy names it: usage-<customerId>-<from>-<to>.csv, the id cut to letters, digits, - and _. */
export function usageCsvName(customerId: string, from: string, to: string): string {
    return `usage-${customerId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64)}-${from}-${to}.csv`
}
