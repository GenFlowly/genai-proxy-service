import React from 'react'
import Navbar from '../../components/navbar/Navbar'
import { useDocumentTitle } from '../../hooks/useDocumentTitle'
import { Hero } from './sections/Hero'
import { LandingNav } from './sections/LandingNav'
import { Thinking } from './sections/Thinking'
import { AgentMaker } from './sections/AgentMaker'
import { Privacy } from './sections/Privacy'
import { Memory } from './sections/Memory'
import { MacApp } from './sections/MacApp'
import { Closing } from './sections/Closing'
import { Footer } from './sections/Footer'
import styles from './LandingPage.module.scss'

/** The site's front page for visitors who are not signed in. */
export default function LandingPage(): React.ReactElement {
    useDocumentTitle([])

    return (
        <div className={styles.page} data-testid="landing-page">
            <Navbar menu={<LandingNav />} />
            <main className={styles.main}>
                <Hero />
                <Thinking />
                <AgentMaker />
                <Privacy />
                <Memory />
                <MacApp />
                <Closing />
            </main>
            <Footer />
        </div>
    )
}
