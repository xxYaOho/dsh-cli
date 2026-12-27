import fs from 'node:fs/promises'
import path from 'node:path'
import { ProtocolError, type ImageMediaType, type ImageReference } from '../protocol/types.js'
import { detectImageMediaType } from '../protocol/image-refs.js'
import type { DshAttachmentStore, DshImageAttachmentRef } from './dsh-types.js'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Read turn image paths and admit them through the DSH attachment store.
 * Returns durable image references in the exact order of `images`, which
 * matches the `attached` entries of the message's image mapping block.
 */
export async function admitTurnImages(
  store: DshAttachmentStore | undefined,
  images: readonly ImageReference[] | undefined,
): Promise<DshImageAttachmentRef[]> {
  if (images === undefined || images.length === 0) return []
  if (store === undefined) {
    throw new ProtocolError('IMAGE_ATTACHMENTS_UNAVAILABLE', 'Image attachment store is not available')
  }
  const seen = new Set<number>()
  const inputs: Array<{ data: Uint8Array; mediaType: ImageMediaType; name: string }> = []
  for (const image of images) {
    if (
      !Number.isSafeInteger(image.index) ||
      image.index < 1 ||
      seen.has(image.index) ||
      typeof image.path !== 'string' ||
      image.path.length === 0
    ) {
      throw new ProtocolError('INVALID_IMAGE_REFERENCE', 'Invalid image reference in turn.send')
    }
    seen.add(image.index)
    let data: Uint8Array
    try {
      data = new Uint8Array(await fs.readFile(image.path))
    } catch (error) {
      throw new ProtocolError('IMAGE_READ_FAILED', `Cannot read image ${image.path}: ${errorMessage(error)}`, {
        cause: error,
      })
    }
    const mediaType = detectImageMediaType(data)
    if (mediaType === undefined) {
      throw new ProtocolError('UNSUPPORTED_IMAGE_TYPE', `Unsupported image format: ${image.path}`)
    }
    inputs.push({ data, mediaType, name: path.basename(image.path) })
  }

  let refs: readonly DshImageAttachmentRef[]
  try {
    refs = await store.saveImages(inputs)
  } catch (error) {
    throw new ProtocolError('IMAGE_ATTACHMENT_FAILED', `Failed to attach images: ${errorMessage(error)}`, {
      cause: error,
    })
  }
  if (refs.length !== images.length) {
    throw new ProtocolError(
      'IMAGE_ATTACHMENT_FAILED',
      `Attachment store returned ${refs.length} references for ${images.length} images`,
    )
  }
  return [...refs]
}
