import React from 'react'
import { act, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { HostRefusalNotice } from './HostRefusalNotice'
import { ToastProvider, useToast } from '../../../context/ToastContext'
import { clearHostRefusal, recordHostRefusal, recordLeftChange } from '../../../stores/hostRefusalStore'
import { noteHostRefusal } from '../../../queryClient'
import { setPageAccount } from '../../../utils/accountFetch'
import { ServerMessageError } from '../../../utils/serverMessage'

const renderNotice = () => render(
    <MemoryRouter>
        <ToastProvider>
            <HostRefusalNotice />
        </ToastProvider>
    </MemoryRouter>
)

const LOST = 'Something went wrong. This may have been done, so check before you try again.'

describe('HostRefusalNotice', () => {
    beforeEach(() => clearHostRefusal())
    afterEach(() => setPageAccount(undefined))

    test('shows a host refusal in the app\'s words the moment it is classified', () => {
        renderNotice()
        act(() => { recordHostRefusal({ code: 'LOGIN_REQUIRED', params: { feature: 'sharing' } }) })
        expect(screen.getByText('Sign in to use sharing.')).toBeInTheDocument()
    })

    test('says the same refusal once on a page', () => {
        renderNotice()
        act(() => {
            recordHostRefusal({ code: 'LOGIN_REQUIRED', params: { feature: 'sharing' } })
            recordHostRefusal({ code: 'LOGIN_REQUIRED', params: { feature: 'sharing' } })
        })
        expect(screen.getAllByText('Sign in to use sharing.')).toHaveLength(1)
    })

    test('says of each change that it was not done, in plain words, and leaves it to the call that made it (UA-846)', () => {
        renderNotice()
        act(() => { recordHostRefusal({ code: 'ACCOUNT_CHANGED' }) })
        act(() => { recordHostRefusal({ code: 'ACCOUNT_CHANGED' }) })
        expect(screen.getAllByText("You switched accounts, so this wasn't done.")).toHaveLength(2)
        act(() => noteHostRefusal(new ServerMessageError('x', 409, 'ACCOUNT_CHANGED')))
        expect(screen.getAllByText("You switched accounts, so this wasn't done.")).toHaveLength(2)
    })

    test('says of each change the engine stopped with that it may have been done (UA-847)', () => {
        renderNotice()
        act(() => { recordHostRefusal({ code: 'ENGINE_STOPPED' }) })
        act(() => { recordHostRefusal({ code: 'ENGINE_STOPPED' }) })
        expect(screen.getAllByText('The engine stopped before it answered. This may have been done, so check before you try again.')).toHaveLength(2)
    })

    test('says of each change of the account before that it was not done, or may not have been (UA-852)', () => {
        renderNotice()
        for (const [account, before] of [[null, 'you switched accounts'], [undefined, 'you were signed out']] as const) {
            setPageAccount(account)
            for (const mayBeDone of [false, false, true]) act(() => recordLeftChange(mayBeDone))
            expect(screen.getAllByText(`A change you made before ${before} wasn't done.`)).toHaveLength(2)
            expect(screen.getAllByText(`A change you made before ${before} may not have been done.`)).toHaveLength(1)
        }
    })

    test.each([['before', true], ['after', false]])(
        'the same words of the page whose change it was, %s the notice, are said once; the next lost change is told of again (UA-851)', (_when, pageFirst) => {
            let showToast: ReturnType<typeof useToast>['showToast'] = () => ''
            const Page = () => { showToast = useToast().showToast; return null }
            render(<MemoryRouter><ToastProvider><HostRefusalNotice /><Page /></ToastProvider></MemoryRouter>)
            const steps = [() => { showToast(LOST) }, () => { recordHostRefusal({ code: 'ANSWER_LOST' }) }]
            for (const step of pageFirst ? steps : steps.reverse()) act(step)
            expect(screen.getAllByText(LOST)).toHaveLength(1)
            act(() => { recordHostRefusal({ code: 'ANSWER_LOST' }) })
            expect(screen.getAllByText(LOST)).toHaveLength(2)
        })

    test('two toasts of the page itself with the same words both show', () => {
        let showToast: ReturnType<typeof useToast>['showToast'] = () => ''
        const Page = () => { showToast = useToast().showToast; return null }
        render(<MemoryRouter><ToastProvider><Page /></ToastProvider></MemoryRouter>)
        act(() => { showToast('Saved') })
        act(() => { showToast('Saved') })
        expect(screen.getAllByText('Saved')).toHaveLength(2)
    })

    test('tells what was refused before it stood, all of it, and none of it again when it stands anew', () => {
        setPageAccount(null)
        recordLeftChange(true)
        recordLeftChange(false)
        const { unmount } = renderNotice()
        const told = () => screen.queryAllByText(/^A change you made before you switched accounts/).map(notice => notice.textContent)
        expect(told()).toEqual([
            'A change you made before you switched accounts may not have been done.',
            "A change you made before you switched accounts wasn't done.",
        ])
        unmount()
        renderNotice()
        expect(told()).toEqual([])
    })

    test('ignores a code that is not a host refusal', () => {
        renderNotice()
        act(() => { recordHostRefusal({ code: 'NOT_FOUND' }) })
        expect(screen.queryByRole('status')).not.toBeInTheDocument()
    })

    test('a query failure with a refusal code reaches it through the query cache', () => {
        renderNotice()
        act(() => noteHostRefusal(new ServerMessageError('x', 401, 'LOGIN_REQUIRED', { feature: 'memory' })))
        expect(screen.getByText('Sign in to use memory.')).toBeInTheDocument()
    })
})
