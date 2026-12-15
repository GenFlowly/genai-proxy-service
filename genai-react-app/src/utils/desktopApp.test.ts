import { isDesktopApp, signInRedirectUri, silentSignInInFrame } from './desktopApp';

const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';
const MAC_APP = `${CHROME} GenflowlyDesktop/0.1.0 runner/7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f`;
const CALLBACK = 'http://127.0.0.1:47103/callback';

describe('isDesktopApp', () => {
    it('knows the Mac app by its marker, and nothing else', () => {
        expect(isDesktopApp(MAC_APP)).toBe(true);
        expect(isDesktopApp(CHROME)).toBe(false);
        expect(isDesktopApp('AI Wrapper/1.0 CFNetwork/1500 Darwin/24.0.0')).toBe(false);
        expect(isDesktopApp('NotGenflowlyDesktop/1.0')).toBe(false);
    });
});

describe('signInRedirectUri', () => {
    it("sends the Mac app's sign-in back to the Mac app", () => {
        expect(signInRedirectUri('http://localhost:3000', MAC_APP, CALLBACK)).toBe(CALLBACK);
    });

    it('keeps every browser on this site', () => {
        expect(signInRedirectUri('http://localhost:3000', CHROME, CALLBACK)).toBe('http://localhost:3000');
    });

    it('keeps the Mac app on this site when the build has no return page', () => {
        expect(signInRedirectUri('https://genflowly.com', MAC_APP, '')).toBe('https://genflowly.com');
    });
});

describe('silentSignInInFrame', () => {
    it("is off in the Mac app, whose return page can't answer a hidden frame", () => {
        expect(silentSignInInFrame(MAC_APP, CALLBACK)).toBe(false);
    });

    it('stays on in every browser', () => {
        expect(silentSignInInFrame(CHROME, CALLBACK)).toBe(true);
    });

    it('stays on in the Mac app when the build sends sign-in back to this site', () => {
        expect(silentSignInInFrame(MAC_APP, '')).toBe(true);
    });
});
