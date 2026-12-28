let lostChange = false

/** A change may have been done without an answer: what the page shows can be out of date. */
export function noteLostChange(): void {
    lostChange = true
}

/** Whether a change was lost since this was last asked. */
export function takeLostChange(): boolean {
    const lost = lostChange
    lostChange = false
    return lost
}
