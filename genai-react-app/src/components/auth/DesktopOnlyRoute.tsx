import React from 'react'
import { Navigate, Outlet } from 'react-router'
import { isDesktopApp } from '../../utils/desktopApp'
import { spacePath } from '../../hooks/useSpace'

/** Pages that exist only inside the Mac app (Build); a browser lands on Chat instead. */
export const DesktopOnlyRoute: React.FC = () =>
    isDesktopApp(navigator.userAgent) ? <Outlet /> : <Navigate to={spacePath('chat')} replace />
