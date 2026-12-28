import i18n from '../i18n'
import { ModerationError } from '../services/moderationService'
import { SharingError, SharingFailure } from '../services/sharingService'
import { ServerMessageError, serverMessageText } from './serverMessage'
import { sharingFailureText } from './sharingFailure'

const refused = (code: string) => new ServerMessageError(serverMessageText({ code }), 403, code)
const failure = (username: string, removed: boolean, error: unknown = new Error('network')): SharingFailure =>
    ({ user: { customerId: username === 'Public' ? 'PUBLIC' : `CU-${username}`, username }, removed, error })
const said = (...failures: SharingFailure[]) => sharingFailureText(i18n.t, new SharingError(failures))

describe("what a save of sharing says when it didn't change everybody's access (UA-862)", () => {
    test.each<[string, SharingFailure[], string]>([
        ['someone keeps access', [failure('ann', true)], 'Can still open it: @ann.'],
        ['several keep it, everyone too', [failure('ann', true), failure('Public', true)], 'Can still open it: @ann, everyone.'],
        ['someone gets none, and somebody else keeps it', [failure('ann', true), failure('bo', false)], 'Can still open it: @ann. Access not saved: @bo.'],
        ['the server said why, once for all it is for', [failure('ann', true, refused('CONVERSATION_UNSHARE_FORBIDDEN')), failure('bo', false, refused('CONVERSATION_SHARE_FORBIDDEN'))],
            "Can still open it: @ann. Access not saved: @bo. Only the chat's owner can do this."],
        ['two reasons', [failure('ann', true), failure('bo', false, new ModerationError("You can't share with this user.", 'BLOCKED')), failure('cy', false, refused('PART_SHARE_FORBIDDEN'))],
            "Can still open it: @ann. Access not saved: @bo. You can't share with this user. Access not saved: @cy. Only the part's creator and people it's shared with to edit can share it."],
        ['an answer was lost: the notice says what that means', [failure('ann', true, refused('ANSWER_LOST')), failure('bo', false, refused('ANSWER_LOST'))],
            'May still be able to open it: @ann. Access may not be saved: @bo.'],
        ['a failure without words of the server', [failure('ann', true, new ServerMessageError('Unshare part failed', 500))], 'Can still open it: @ann.'],
    ])('%s', (_what, failures, text) => expect(said(...failures)).toBe(text))
})
