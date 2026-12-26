import { useEffect, useRef, useState } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import { Icon, UserAvatarButton } from '@genflowly/component-library'
import { ICONS } from '../constants/icons'
import { useSignOut } from './SignOutContext'
import styles from './AccountMenu.module.css'

/** The navbar avatar; Sign out sits behind it, under the signed-in email. */
export default function AccountMenu() {
    const { user } = useAuth0()
    const signOut = useSignOut()
    const [open, setOpen] = useState(false)
    const rootRef = useRef<HTMLDivElement>(null)

    useEffect(() => {
        if (!open) return
        const closeOnOutside = (event: PointerEvent) => {
            if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
        }
        const closeOnEscape = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setOpen(false)
        }
        document.addEventListener('pointerdown', closeOnOutside)
        document.addEventListener('keydown', closeOnEscape)
        return () => {
            document.removeEventListener('pointerdown', closeOnOutside)
            document.removeEventListener('keydown', closeOnEscape)
        }
    }, [open])

    const displayName = user?.name || user?.email || 'Account'

    return (
        <div className={styles.account} ref={rootRef}>
            <UserAvatarButton
                displayName={displayName}
                displayPicture={user?.picture}
                aria-haspopup="menu"
                aria-expanded={open}
                onClick={() => setOpen((current) => !current)}
                data-testid="user-avatar-button"
            />
            {open && (
                <div className={styles.menu} role="menu" data-testid="account-menu">
                    {user?.email && (
                        <div className={styles.header}>
                            <div className={styles.label}>Signed in as</div>
                            <div className={styles.email}>{user.email}</div>
                        </div>
                    )}
                    <button type="button" role="menuitem" className={styles.signOut} onClick={signOut} data-testid="sign-out">
                        <Icon src={ICONS.LOGOUT} size={16} />
                        <span>Sign out</span>
                    </button>
                </div>
            )}
        </div>
    )
}
