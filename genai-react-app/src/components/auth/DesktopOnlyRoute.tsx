import React from 'react'
import { Navigate, Outlet } from 'react-router'
import { isDesktopApp } from '../../utils/desktopApp'
import { useAuth } from '../../context/AuthContext'
import { spacePath } from '../../hooks/useSpace'

/**
 * Pages that exist only inside the Mac app (Build), or under a host that announces an identity, as
 * the local stack and Playwright do; a browser on its own lands on Chat instead.
 */
export const DesktopOnlyRoute: React.FC = () => {
    const { hostIdentity } = useAuth()
    return isDesktopApp(navigator.userAgent) || hostIdentity ? <Outlet /> : <Navigate to={spacePath('chat')} replace />
}
