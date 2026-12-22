import React from 'react'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MacFoldersSettings } from './MacFoldersSettings'
import { useToast } from '../../../../context/ToastContext'
import { installMacBridge, removeMacBridge, renderSettingsPage } from '../../settingsTestUtils'

jest.mock('../../../../context/ToastContext')

const mockUseToast = useToast as jest.Mock

const WEBSITE = { name: 'website', folder: '/Users/nk/code/website', exists: true }
const OLD_API = { name: 'old-api', folder: '/Users/nk/code/old-api', exists: false }

describe('MacFoldersSettings', () => {
    const showToast = jest.fn()

    beforeEach(() => {
        jest.clearAllMocks()
        mockUseToast.mockReturnValue({ showToast })
    })

    afterEach(() => removeMacBridge())

    test('lists each workspace with its folder, and marks one that is missing', async () => {
        installMacBridge({ folders: jest.fn().mockResolvedValue([WEBSITE, OLD_API]) })
        renderSettingsPage(<MacFoldersSettings />)

        const website = await screen.findByTestId('mac-folder-website')
        expect(screen.getByRole('heading', { level: 1, name: 'Folders on this Mac' })).toBeInTheDocument()
        expect(screen.getAllByText('2 folders').length).toBeGreaterThan(0)
        expect(website).toHaveTextContent('website')
        expect(website).toHaveTextContent('/Users/nk/code/website')
        expect(screen.queryByTestId('mac-folder-missing-website')).not.toBeInTheDocument()
        expect(screen.getByTestId('mac-folder-old-api')).toHaveTextContent('/Users/nk/code/old-api')
        expect(screen.getByTestId('mac-folder-missing-old-api')).toHaveTextContent('Missing')
    })

    test('Change… opens the Mac\'s folder picker, then reads the list again', async () => {
        const moved = { ...OLD_API, folder: '/Users/nk/code/api', exists: true }
        const bridge = installMacBridge({
            folders: jest.fn().mockResolvedValueOnce([WEBSITE, OLD_API]).mockResolvedValue([WEBSITE, moved]),
        })
        renderSettingsPage(<MacFoldersSettings />)

        await userEvent.click(await screen.findByTestId('mac-folder-change-old-api'))

        expect(bridge.changeFolder).toHaveBeenCalledWith('old-api')
        await waitFor(() => expect(screen.getByTestId('mac-folder-old-api')).toHaveTextContent('/Users/nk/code/api'))
        expect(screen.queryByTestId('mac-folder-missing-old-api')).not.toBeInTheDocument()
        expect(showToast).toHaveBeenCalledWith('Folder changed.')
    })

    test('closing the picker without a folder changes nothing and says nothing', async () => {
        const bridge = installMacBridge({
            folders: jest.fn().mockResolvedValue([WEBSITE]),
            changeFolder: jest.fn().mockResolvedValue(false),
        })
        renderSettingsPage(<MacFoldersSettings />)

        await userEvent.click(await screen.findByTestId('mac-folder-change-website'))

        await waitFor(() => expect(bridge.folders).toHaveBeenCalledTimes(2))
        expect(showToast).not.toHaveBeenCalled()
    })

    test('Forget removes it from the list', async () => {
        const bridge = installMacBridge({
            folders: jest.fn().mockResolvedValueOnce([WEBSITE, OLD_API]).mockResolvedValue([WEBSITE]),
        })
        renderSettingsPage(<MacFoldersSettings />)

        await userEvent.click(await screen.findByTestId('mac-folder-forget-old-api'))

        expect(bridge.forgetFolder).toHaveBeenCalledWith('old-api')
        await waitFor(() => expect(screen.queryByTestId('mac-folder-old-api')).not.toBeInTheDocument())
        expect(showToast).toHaveBeenCalledWith('old-api forgotten.')
        expect(screen.getAllByText('1 folder').length).toBeGreaterThan(0)
    })

    test('a failed call says so', async () => {
        installMacBridge({
            folders: jest.fn().mockResolvedValue([WEBSITE]),
            forgetFolder: jest.fn().mockRejectedValue(new Error('')),
        })
        renderSettingsPage(<MacFoldersSettings />)

        await userEvent.click(await screen.findByTestId('mac-folder-forget-website'))

        await waitFor(() => expect(showToast).toHaveBeenCalledWith("The Mac app couldn't do that. Please try again."))
        expect(screen.getByTestId('mac-folder-website')).toBeInTheDocument()
    })

    test('says when there are none yet', async () => {
        installMacBridge()
        renderSettingsPage(<MacFoldersSettings />)

        expect(await screen.findByText(
            'No folders yet. The Mac app asks for one the first time a step runs in a workspace.'
        )).toBeInTheDocument()
        expect(screen.queryByTestId(/^mac-folder-/)).not.toBeInTheDocument()
    })

    test('says when the list could not be read, and tries again', async () => {
        const bridge = installMacBridge({
            folders: jest.fn().mockRejectedValueOnce(new Error('ipc closed')).mockResolvedValue([WEBSITE]),
        })
        renderSettingsPage(<MacFoldersSettings />)

        expect(await screen.findByTestId('mac-folders-error')).toHaveTextContent("Couldn't read the folders on this Mac.")

        await userEvent.click(screen.getByTestId('mac-folders-retry'))

        expect(await screen.findByTestId('mac-folder-website')).toBeInTheDocument()
        expect(bridge.folders).toHaveBeenCalledTimes(2)
    })
})
