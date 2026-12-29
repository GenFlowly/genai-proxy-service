/** The id that stands for everyone in an item's shares: its public link, or the Library. */
export const PUBLIC = 'PUBLIC'

export interface SearchUserResponse {
    customerId: string;
    name?: string;
    username: string;
    picture?: string;
    role?: 'VIEW' | 'EDIT';
}

export interface CustomerProfileResponse {
    customerId: string;
    name?: string;
    email?: string;
    username?: string;
    picture?: string;
    isDiscoverable: boolean;
}
