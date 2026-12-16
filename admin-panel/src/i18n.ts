import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'

/**
 * The component library labels a few of its own controls through react-i18next (the phone
 * header's buttons, the breadcrumb, the editors' loading text). The panel is English only, so
 * this instance holds just those strings, worded as the web app words them.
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
                },
                common: {
                    breadcrumbs: { ariaLabel: 'Breadcrumbs' },
                    textContainer: {
                        copyCode: 'Copy Code',
                        copyResponse: 'Copy Response',
                        askSelection: 'Ask',
                        loadingContentRenderer: 'Loading content renderer...',
                    },
                },
                editor: { textEditor: { loadingEditor: 'Loading editor...' } },
            },
        },
    },
})

export default i18n
