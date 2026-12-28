import React, { useState, useEffect, useRef } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { useAuth } from '../../../context/AuthContext';
import { Modal } from '@genflowly/component-library';
import { PillButton } from '@genflowly/component-library';
import { searchUserByUsername } from '../../../services/userService';
import { blockUser } from '../../../services/moderationService';
import { PUBLIC, SearchUserResponse } from '../../../models/user.models';
import { ContentRulesLink } from '../ModerationDialogs/ContentRulesLink';
import styles from './ShareModal.module.scss';

export type VisibilityMode = 'PRIVATE' | 'PUBLIC' | 'SPECIFIC';

interface ShareModalProps {
    isOpen: boolean;
    onClose: () => void;
    onSave: (mode: VisibilityMode, users: SearchUserResponse[], removedUsers: SearchUserResponse[]) => Promise<void>;
    entityId?: string;
    fetchSharedUsers?: (entityId: string) => Promise<SearchUserResponse[]>;
}

const ShareModal: React.FC<ShareModalProps> = ({ isOpen, onClose, onSave, entityId, fetchSharedUsers }) => {
    const { t } = useTranslation();
    const { getAccessTokenSilently } = useAuth();
    const [mode, setMode] = useState<VisibilityMode>('PRIVATE');
    const [searchTerm, setSearchTerm] = useState('');
    const [searchResults, setSearchResults] = useState<SearchUserResponse[]>([]);
    const [isSearching, setIsSearching] = useState(false);
    const [selectedUsers, setSelectedUsers] = useState<SearchUserResponse[]>([]);
    const [initialUsers, setInitialUsers] = useState<SearchUserResponse[]>([]);
    const [isSaving, setIsSaving] = useState(false);
    // A save belongs to the opening it was made in: the next one has its own, and isn't closed by it.
    const openingRef = useRef(0);
    useEffect(() => {
        openingRef.current += 1;
        setIsSaving(false);
    }, [isOpen, entityId]);
    // A save compares with who has access, so there is none before that list is here.
    const [loadedFor, setLoadedFor] = useState<string | null>(null);
    const [loadFailed, setLoadFailed] = useState(false);
    const [loadAttempt, setLoadAttempt] = useState(0);
    const needsList = !!entityId && !!fetchSharedUsers && loadedFor !== entityId;
    const [menuUserId, setMenuUserId] = useState<string | null>(null);
    const [blockingUser, setBlockingUser] = useState<SearchUserResponse | null>(null);
    const [isBlocking, setIsBlocking] = useState(false);
    const [blockMessage, setBlockMessage] = useState<{ text: string; failed: boolean } | null>(null);

    // Callers pass a new function on every render, and a reload resets the form.
    // A phone keyboard opening re-renders the parent, so the load keys on the dialog opening only.
    const fetchSharedUsersRef = useRef(fetchSharedUsers);
    useEffect(() => {
        fetchSharedUsersRef.current = fetchSharedUsers;
    }, [fetchSharedUsers]);

    useEffect(() => {
        const fetchSharedUsers = fetchSharedUsersRef.current;
        if (!isOpen) {
            setMode('PRIVATE');
            setSearchTerm('');
            setSearchResults([]);
            setSelectedUsers([]);
            setInitialUsers([]);
            setMenuUserId(null);
            setBlockingUser(null);
            setBlockMessage(null);
            setLoadedFor(null);
        } else if (entityId && fetchSharedUsers) {
            let left = false;
            fetchSharedUsers(entityId)
                .then(users => {
                    if (left) return;
                    const publicUser = users.find(u => u.customerId === PUBLIC);
                    if (publicUser) {
                        setMode('PUBLIC');
                        const specificUsers = users.filter(u => u.customerId !== PUBLIC);
                        setSelectedUsers(specificUsers);
                        setInitialUsers(users);
                    } else if (users.length > 0) {
                        setMode('SPECIFIC');
                        setSelectedUsers(users);
                        setInitialUsers(users);
                    } else {
                        setMode('PRIVATE');
                        setSelectedUsers([]);
                        setInitialUsers([]);
                    }
                    setLoadedFor(entityId);
                })
                .catch(err => {
                    console.error('Failed to fetch shared users', err);
                    if (!left) setLoadFailed(true);
                });
            return () => { left = true; setLoadFailed(false); };
        }
        return undefined;
    }, [isOpen, entityId, loadAttempt]);

    useEffect(() => {
        const delayDebounceFn = setTimeout(async () => {
            if (searchTerm.length >= 3) {
                setIsSearching(true);
                try {
                    const token = await getAccessTokenSilently();
                    const result = await searchUserByUsername(token, searchTerm);
                    setSearchResults(result || []);
                } catch (err) {
                    console.error(err);
                    setSearchResults([]);
                } finally {
                    setIsSearching(false);
                }
            } else {
                setSearchResults([]);
            }
        }, 500);

        return () => clearTimeout(delayDebounceFn);
    }, [searchTerm, getAccessTokenSilently]);

    const handleAddUser = (user: SearchUserResponse) => {
        if (!selectedUsers.some(u => u.customerId === user.customerId)) {
            setSelectedUsers(prev => [...prev, { ...user, role: 'VIEW' }]);
            setSearchTerm('');
            setSearchResults([]);
        }
    };

    const handleRemoveUser = (customerId: string) => {
        setSelectedUsers(prev => prev.filter(u => u.customerId !== customerId));
    };

    const handleRoleChange = (customerId: string, role: 'VIEW' | 'EDIT') => {
        setSelectedUsers(prev => prev.map(u => u.customerId === customerId ? { ...u, role } : u));
    };

    const displayName = (user: SearchUserResponse) => `@${user.username}`;

    const handleBlock = async (user: SearchUserResponse) => {
        setIsBlocking(true);
        setBlockMessage(null);
        try {
            await blockUser(await getAccessTokenSilently(), user.customerId);
            setSelectedUsers(prev => prev.filter(u => u.customerId !== user.customerId));
            setInitialUsers(prev => prev.filter(u => u.customerId !== user.customerId));
            setBlockMessage({ text: t('common.shareModal.blocked', { name: displayName(user) }), failed: false });
        } catch (err) {
            console.error('Failed to block user', err);
            setBlockMessage({ text: t('common.shareModal.blockFailed', { name: displayName(user) }), failed: true });
        } finally {
            setIsBlocking(false);
            setBlockingUser(null);
        }
    };

    const handleSave = async () => {
        const opening = openingRef.current;
        setIsSaving(true);
        try {
            let finalUsers: SearchUserResponse[] = [];
            if (mode === 'SPECIFIC') {
                finalUsers = selectedUsers;
            } else if (mode === 'PUBLIC') {
                // The public link is view-only: the server refuses EDIT for it.
                finalUsers = [{
                    customerId: PUBLIC,
                    username: 'Public',
                    role: 'VIEW'
                }];
            }
            
            const removedUsers = initialUsers.filter(initialUser => 
                !finalUsers.some(finalUser => finalUser.customerId === initialUser.customerId)
            );
            
            await onSave(mode, finalUsers, removedUsers);
            if (openingRef.current === opening) onClose();
        } catch (err) {
            console.error(err);
        } finally {
            if (openingRef.current === opening) setIsSaving(false);
        }
    };

    return (
        <Modal isOpen={isOpen} onClose={onClose} title={t('common.shareModal.title')}>
            {needsList && loadFailed ? (
                <div className={styles.container}>
                    <p className={styles.blockError} role="alert">{t('common.shareModal.loadFailed')}</p>
                    <div className={styles.actions}>
                        <PillButton label={t('common.shareModal.cancel')} variant="secondary" onClick={onClose} />
                        <PillButton label={t('common.shareModal.tryAgain')} variant="primary" onClick={() => setLoadAttempt(attempt => attempt + 1)} />
                    </div>
                </div>
            ) : needsList ? (
                <div style={{ padding: '20px', textAlign: 'center' }}>{t('common.shareModal.loading')}</div>
            ) : (
            <div className={styles.container}>
                <div className={styles.optionsGroup}>
                    <label className={styles.radioLabel}>
                        <input 
                            type="radio" 
                            checked={mode === 'PRIVATE'} 
                            onChange={() => setMode('PRIVATE')} 
                        />
                        <span>{t('common.shareModal.notSharedPrivate')}</span>
                    </label>
                    <label className={styles.radioLabel}>
                        <input 
                            type="radio" 
                            checked={mode === 'PUBLIC'} 
                            onChange={() => setMode('PUBLIC')} 
                        />
                        <span>{t('common.shareModal.makePublicToEveryone')}</span>
                    </label>
                    <label className={styles.radioLabel}>
                        <input 
                            type="radio" 
                            checked={mode === 'SPECIFIC'} 
                            onChange={() => setMode('SPECIFIC')} 
                        />
                        <span>{t('common.shareModal.shareWithOnlySomeUsers')}</span>
                    </label>
                </div>

                {mode === 'PUBLIC' && (
                    <div className={styles.publicSection}>
                        <span>{t('common.shareModal.roleForEveryone')}</span>
                        <span data-testid="share-public-role">{t('common.shareModal.view')}</span>
                    </div>
                )}

                {mode === 'SPECIFIC' && (
                    <div className={styles.specificSection}>
                        <div className={styles.searchRow}>
                            <input
                                type="text"
                                placeholder={t('common.shareModal.searchUsernamePlaceholder')}
                                value={searchTerm}
                                onChange={(e) => setSearchTerm(e.target.value)}
                                className={styles.searchInput}
                            />
                        </div>
                        {isSearching && <div className={styles.searchingText}>{t('common.shareModal.searching')}</div>}
                        {searchResults.length > 0 && (
                            <div className={styles.suggestionsList}>
                                {searchResults.map(user => (
                                    <div 
                                        key={user.customerId} 
                                        className={styles.suggestionItem}
                                        onClick={() => handleAddUser(user)}
                                    >
                                        <strong>{user.username}</strong> {user.name ? `(${user.name})` : ''}
                                    </div>
                                ))}
                            </div>
                        )}
                        {searchResults.length === 0 && searchTerm.length >= 3 && !isSearching && (
                            <div className={styles.searchMiss}>
                                {t('common.shareModal.noUsersFound', { searchTerm })}
                            </div>
                        )}
                        
                        {selectedUsers.length > 0 && (
                            <div className={styles.selectedSection}>
                                <h4>{t('common.shareModal.sharedWith')}</h4>
                                <div className={styles.tagsContainer}>
                                    {selectedUsers.map(user => (
                                        <div key={user.customerId} className={styles.tag}>
                                            <span>{user.username}</span>
                                            <select 
                                                value={user.role || 'VIEW'} 
                                                onChange={(e) => handleRoleChange(user.customerId, e.target.value as 'VIEW' | 'EDIT')}
                                                className={styles.roleSelect}
                                            >
                                                <option value="VIEW">{t('common.shareModal.view')}</option>
                                                <option value="EDIT">{t('common.shareModal.edit')}</option>
                                            </select>
                                            <div className={styles.rowMenu}>
                                                <button
                                                    type="button"
                                                    aria-label={t('common.shareModal.moreActions', { name: displayName(user) })}
                                                    aria-haspopup="menu"
                                                    aria-expanded={menuUserId === user.customerId}
                                                    onClick={() => setMenuUserId(id => id === user.customerId ? null : user.customerId)}
                                                    data-testid={`share-user-menu-${user.customerId}`}
                                                >
                                                    &#8943;
                                                </button>
                                                {menuUserId === user.customerId && (
                                                    <div className={styles.rowMenuList} role="menu">
                                                        <button
                                                            type="button"
                                                            role="menuitem"
                                                            onClick={() => { setMenuUserId(null); handleRemoveUser(user.customerId); }}
                                                        >
                                                            {t('common.shareModal.remove')}
                                                        </button>
                                                        <button
                                                            type="button"
                                                            role="menuitem"
                                                            className={styles.rowMenuDanger}
                                                            onClick={() => { setMenuUserId(null); setBlockingUser(user); }}
                                                            data-testid={`share-user-block-${user.customerId}`}
                                                        >
                                                            {t('common.shareModal.block', { name: displayName(user) })}
                                                        </button>
                                                    </div>
                                                )}
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        )}
                    </div>
                )}

                {blockingUser && (
                    <div className={styles.blockConfirm} role="alertdialog" data-testid="share-block-confirm">
                        <span>{t('common.shareModal.blockConfirm', { name: displayName(blockingUser) })}</span>
                        <div className={styles.blockConfirmActions}>
                            <button type="button" onClick={() => setBlockingUser(null)} disabled={isBlocking}>
                                {t('common.shareModal.cancel')}
                            </button>
                            <button
                                type="button"
                                className={styles.rowMenuDanger}
                                onClick={() => handleBlock(blockingUser)}
                                disabled={isBlocking}
                                data-testid="share-block-confirm-button"
                            >
                                {t('moderation.block.confirm')}
                            </button>
                        </div>
                    </div>
                )}
                {blockMessage && (
                    <p className={blockMessage.failed ? styles.blockError : styles.blockDone} role="status">{blockMessage.text}</p>
                )}

                <p className={styles.rulesNote}>
                    <Trans
                        i18nKey="common.shareModal.rulesNote"
                        components={{ rules: <ContentRulesLink className={styles.rulesLink} /> }}
                    />
                </p>

                <div className={styles.actions}>
                    <PillButton
                        label={t('common.shareModal.cancel')}
                        variant="secondary"
                        onClick={onClose}
                        disabled={isSaving}
                    />
                    <PillButton
                        label={isSaving ? t('common.shareModal.saving') : t('common.shareModal.save')}
                        variant="primary" 
                        onClick={handleSave} 
                        disabled={isSaving || (mode === 'SPECIFIC' && selectedUsers.length === 0)} 
                    />
                </div>
            </div>
            )}
        </Modal>
    );
};

export default ShareModal;
