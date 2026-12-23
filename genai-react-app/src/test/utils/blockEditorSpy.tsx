import React, { forwardRef } from 'react'
import type { Block, BlockEditorHandle, BlockEditorProps } from '@genflowly/component-library'

/**
 * The library's real BlockEditor, remembering the blocks its host last gave
 * it. Mock '@genflowly/component-library' with this as BlockEditor to read
 * the sheet's content in a test; everything else is the real editor.
 */
const { BlockEditor: RealBlockEditor } = jest.requireActual('@genflowly/component-library') as {
    BlockEditor: React.ForwardRefExoticComponent<BlockEditorProps & React.RefAttributes<BlockEditorHandle>>
}

let latest: Block[] = []

const BlockEditorSpy = forwardRef<BlockEditorHandle, BlockEditorProps>(function BlockEditorSpy(props, ref) {
    latest = props.value
    return <RealBlockEditor {...props} ref={ref} />
})

/** The blocks the sheet holds now. */
export const sheetBlocks = (): Block[] => latest

export default BlockEditorSpy
