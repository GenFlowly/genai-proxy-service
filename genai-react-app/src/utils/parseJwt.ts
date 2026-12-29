function claimsOf(token: string): any {
    const base64Url = token.split('.')[1];
    const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
    const jsonPayload = decodeURIComponent(
        atob(base64)
            .split('')
            .map(c => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2))
            .join('')
    );
    return JSON.parse(jsonPayload);
}

/** Whose token it is; null for one that isn't a JWT or names nobody. */
export function tokenSubject(token: string): string | null {
    try {
        const subject = claimsOf(token)?.sub;
        return typeof subject === 'string' && subject ? subject : null;
    } catch {
        return null;
    }
}

export function parseJwt(token: string): any {
    try {
        return claimsOf(token);
    } catch (error) {
        console.error('Failed to parse JWT:', error);
        return null;
    }
}
