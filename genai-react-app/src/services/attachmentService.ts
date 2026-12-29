import { HttpMethod } from '../constants/http'
import { endpoints } from '../config/endpoints'
import { fetchWithRetry } from '../utils/apiUtils'
import {
    AttachmentRef,
    CreateAttachmentUploadResponse,
    GetAttachmentUrlResponse,
} from '../models/attachment.models'
import { serverMessageErrorFrom } from '../utils/serverMessage'

/**
 * Media type declared for files the browser cannot type. Browsers report
 * `file.type === ''` for formats they don't know (HEIC/HEIF from iPhones on
 * Chrome/Firefox/Windows, JPEG XL, camera formats, ...).
 */
export const UNKNOWN_ATTACHMENT_MEDIA_TYPE = 'application/octet-stream'

/** Whether the address is one of the page's own origin, as the Mac app's answers are. */
function isOwnAddress(url: string): boolean {
    try {
        const { protocol, host } = new URL(url, window.location.href)
        return protocol === window.location.protocol && host === window.location.host
    } catch {
        return false
    }
}

/**
 * Uploads an image for use as a message attachment:
 * 1. asks the proxy server for a presigned S3 PUT URL, declaring the file's
 *    media type (or application/octet-stream when the browser reports none)
 * 2. PUTs the file's bytes, unmodified, straight to S3 (no proxy hop)
 * Returns the AttachmentRef to include in the generate request.
 *
 * The ConversationWidget hands in images already converted to a PNG within
 * the backend's limits by the component library's prepareImageForUpload.
 *
 * No image-type or size restriction is applied here or by the proxy: the
 * proxy only normalizes the declared media type (blank, malformed, non-image
 * or SVG values become application/octet-stream) and returns that *effective*
 * type, which is bound
 * into the presigned PUT signature, so the PUT must use it rather than
 * `file.type`. The retrieval-server sniffs the real format from the bytes and
 * converts/compresses losslessly for the LLM vendors; the original object in
 * S3 is never modified.
 */
export async function uploadAttachment(token: string, file: File): Promise<AttachmentRef> {
    const presignResponse = await fetchWithRetry(endpoints.attachments, {
        method: HttpMethod.POST,
        safeToRepeat: 'file-upload',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
            fileName: file.name || 'pasted-image',
            mediaType: file.type || UNKNOWN_ATTACHMENT_MEDIA_TYPE,
            sizeBytes: file.size,
        }),
    })

    if (!presignResponse.ok) {
        throw await serverMessageErrorFrom(presignResponse, 'Attachment presign failed')
    }

    const presign: CreateAttachmentUploadResponse = await presignResponse.json()

    const uploadResponse = await fetchWithRetry(presign.uploadUrl, {
        method: HttpMethod.PUT,
        safeToRepeat: 'file-upload',
        headers: {
            // The server's effective (normalized) type — it is bound into the
            // presigned signature and may differ from file.type
            'Content-Type': presign.mediaType,
            // The Mac app takes the bytes itself, for the account the upload is for. A storage host never gets the token.
            ...(isOwnAddress(presign.uploadUrl) && { Authorization: `Bearer ${token}` }),
        },
        body: file,
    })

    if (!uploadResponse.ok) {
        throw await serverMessageErrorFrom(uploadResponse, 'Attachment upload to S3 failed')
    }

    return {
        attachmentId: presign.attachmentId,
        s3Key: presign.s3Key,
        mediaType: presign.mediaType,
        // Carry the display name so the backend can name the document to the
        // model (e.g. "[Attached PDF: report.pdf]") and in download cards.
        // Harmless for images (shown as a label only).
        filename: file.name || undefined,
    }
}

/** Presigned GET URL for rendering an attachment owned by the authenticated customer. */
export async function getAttachmentViewUrl(token: string, attachmentId: string): Promise<string> {
    const response = await fetchWithRetry(endpoints.attachmentUrl(attachmentId), {
        method: HttpMethod.GET,
        headers: {
            Authorization: `Bearer ${token}`,
        },
    })

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Get attachment URL failed')
    }

    const data: GetAttachmentUrlResponse = await response.json()
    return data.url
}
