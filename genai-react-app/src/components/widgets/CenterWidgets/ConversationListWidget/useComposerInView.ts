import { useEffect } from 'react'
import { SCROLLER } from './useKeptView'

/**
 * Puts a composer that gets the caret while its place is out of view at the top of the view at
 * once. The library scrolls there smoothly, and each key pressed on the way starts that scroll
 * anew; a step back in it reads as the person leaving, which puts the composer away with the rest
 * of the typing lost.
 */
export function useComposerInView(): void {
    useEffect(() => {
        let frame = 0
        const handleFocus = (event: FocusEvent) => {
            const composer = (event.target as Element).closest('[data-composer-sticky]')
            const scroller = composer?.closest(SCROLLER)
            if (!composer || !scroller) return
            cancelAnimationFrame(frame)
            // The library takes the composer off the bottom of the view as this event ends
            frame = requestAnimationFrame(() => {
                if (composer.getAttribute('data-composer-sticky') === 'true') return
                if (composer.getBoundingClientRect().top < scroller.getBoundingClientRect().bottom) return
                composer.scrollIntoView({ behavior: 'instant' as ScrollBehavior, block: 'start' })
            })
        }
        document.addEventListener('focusin', handleFocus)
        return () => {
            document.removeEventListener('focusin', handleFocus)
            cancelAnimationFrame(frame)
        }
    }, [])
}
