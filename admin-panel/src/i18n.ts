import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import conversation from './locales/conversation.en.json'

/**
 * The component library labels its own controls through react-i18next (the phone header's
 * buttons, the breadcrumb, the button groups' options, the select's placeholder, the editors'
 * loading text, and the agent editor's Try it runs in the chat's thinking panel). The panel is
 * English only, so this instance holds every string the library asks for in these namespaces,
 * worded as the web app words them (conversation.en.json is the web app's `conversation` text
 * for the keys the library uses); i18n.test.ts checks the list against the installed library.
 */
void i18n.use(initReactI18next).init({
    lng: 'en',
    fallbackLng: 'en',
    interpolation: { escapeValue: false },
    resources: {
        en: {
            translation: {
                layout: {
                    mobileMenu: { menu: 'Menu', close: 'Close menu' },
                    mobileHeader: { moreActions: 'More actions' },
                    mobileFullPageModal: { aiSettings: 'AI Settings', closeSettings: 'Close Settings' },
                },
                common: {
                    breadcrumbs: { ariaLabel: 'Breadcrumbs' },
                    attachmentCard: { download: 'Download {{filename}}', error: 'Download failed — click to retry' },
                    citation: {
                        label: 'Source {{index}}: {{title}}',
                        citedTimes_one: 'Cited once in this answer',
                        citedTimes_other: 'Cited {{count}} times in this answer',
                        more: '+{{count}}',
                        moreLabel: '{{count}} more sources',
                    },
                    copyToClipboard: { copied: '✓ Copied', copy: 'Copy' },
                    inputSelectWithHint: { placeholder: 'Select an option' },
                    pillButtonGroup: { toggleOption: 'Toggle {{label}}' },
                    textContainer: {
                        copyCode: 'Copy Code',
                        copyResponse: 'Copy Response',
                        copyPrompt: 'Copy Prompt',
                        askSelection: 'Ask',
                        loadingContentRenderer: 'Loading content renderer...',
                    },
                    toast: { close: 'Close' },
                },
                editor: { textEditor: { loadingEditor: 'Loading editor...' } },
                conversation,
            },
        },
    },
})

export default i18n
