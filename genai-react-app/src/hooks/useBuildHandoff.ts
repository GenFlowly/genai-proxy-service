import { useEffect, useRef } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { useConversation } from '../context/ConversationContext'
import { agentDataBridge, HANDOFF_PARAM } from '../utils/macBridge'
import { spaceOf } from './useSpace'

/**
 * The Build page's side of continuing an imported conversation (UA-395): when the Mac app opens
 * /build?handoff=<token>, the page takes the handoff from the Mac app and puts it in the composer,
 * unsent, and drops the token from the address. The Mac app changes the page in place (pushState
 * and popstate), so this follows every location change, not only the first render. Outside the
 * Mac app, without a token, or when the token was already taken, nothing happens.
 */
export function useBuildHandoff(): void {
    const location = useLocation()
    const navigate = useNavigate()
    const { setDraftPrompt } = useConversation()
    const taken = useRef<string | null>(null)

    const search = location.search ?? ''
    useEffect(() => {
        if (spaceOf(location.pathname) !== 'build') return
        const params = new URLSearchParams(search)
        const token = params.get(HANDOFF_PARAM)
        if (!token) return
        const bridge = agentDataBridge()
        if (!bridge?.takeHandoff) return

        params.delete(HANDOFF_PARAM)
        const rest = params.toString()
        navigate({ pathname: location.pathname, search: rest ? `?${rest}` : '' }, { replace: true })

        // A token is asked for once: coming back to the same address (Back, a second render) asks nothing more
        if (taken.current === token) return
        taken.current = token
        bridge.takeHandoff(token).then(text => {
            if (text) setDraftPrompt(text)
        }).catch(error => {
            console.error('Taking the handoff failed', error)
        })
    }, [location.pathname, search, navigate, setDraftPrompt])
}
