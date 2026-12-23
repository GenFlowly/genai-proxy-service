import type { PartBoxPart, PartPickerItem, PartVisibility } from '@genflowly/component-library'
import { InstructionPartResponse, PartVisibilityValue } from '../../models/instruction.models'
import { PartResponse } from '../../models/part.models'

const PREVIEW_CHARS = 120

/** Whose a part is, from the reader's side: their own, shared with them, or the Library's. */
export function readerVisibility(role: string | null | undefined, visibility: PartVisibilityValue | null | undefined): PartVisibility {
    if (role === 'OWNER') return 'yours'
    return visibility === 'public' ? 'public' : 'shared'
}

/** A part box's picker row, from what the instruction's response says of the part. */
export function boxPart(partId: string, info: InstructionPartResponse | undefined): PartBoxPart {
    return {
        id: partId,
        name: info?.name ?? '',
        creatorName: info?.creatorName ?? '',
        visibility: readerVisibility(info?.role, info?.visibility),
        latestVersion: info?.latestVersion ?? null,
        unavailable: info?.deleted ? 'deleted' : info?.unavailable === true,
    }
}

/** A part as the picker lists it. */
export function pickerItem(part: PartResponse): PartPickerItem {
    return {
        id: part.id,
        name: part.name,
        creatorName: part.creatorName ?? '',
        visibility: readerVisibility(part.role, part.visibility),
        latestVersion: part.version > 0 ? part.version : null,
        preview: part.text.slice(0, PREVIEW_CHARS),
    }
}
