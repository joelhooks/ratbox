import { Schema } from "effect"
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { Agent } from "node:https"
import { Readable } from "node:stream"
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  ListMultipartUploadsCommand,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
  UploadPartCommand,
} from "@aws-sdk/client-s3"
import type { Reservation } from "@ratbox/domain"
import type { StoreConfig } from "./config.ts"
import { fail, Failure } from "./errors.ts"

export const digest = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex")
const missing = (error: unknown) =>
  error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404
const unavailable = () =>
  fail("StoreUnavailable", "The object store is unavailable. Retry when storage is ready.")
export function makeObjects(config: StoreConfig) {
  const client = new S3Client({
    endpoint: config.endpoint,
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    maxAttempts: 1,
    followRegionRedirects: false,
    expectContinueHeader: false,
    requestHandler: {
      connectionTimeout: 10000,
      requestTimeout: 120000,
      throwOnRequestTimeout: true,
      ...(config.ca
        ? {
            httpsAgent: new Agent({
              ca: readFileSync(config.ca),
              keepAlive: true,
              maxSockets: 12,
              minVersion: "TLSv1.3",
            }),
          }
        : {}),
    },
  })
  const Bucket = config.bucket
  const object = (key: string) => ({ Bucket, Key: "originals/" + key })
  async function guard<A>(fn: () => Promise<A>): Promise<A> {
    try {
      return await fn()
    } catch (error) {
      throw Schema.is(Failure)(error) ? error : unavailable()
    }
  }
  const check = () =>
    guard(async () => {
      await client.send(new HeadBucketCommand({ Bucket }))
    })
  const initialize = () =>
    guard(async () => {
      try {
        await client.send(new HeadBucketCommand({ Bucket }))
      } catch (error) {
        if (!missing(error)) throw error
        await client.send(new CreateBucketCommand({ Bucket }))
      }
      await check()
    })
  const exists = (key: string) =>
    guard(async () => {
      try {
        await client.send(new HeadObjectCommand(object(key)))
        return true
      } catch (error) {
        if (missing(error)) return false
        throw error
      }
    })
  const begin = (key: string) =>
    guard(async () => {
      const response = await client.send(
        new CreateMultipartUploadCommand({ ...object(key), ContentType: "application/octet-stream" }),
      )
      if (!response.UploadId) throw unavailable()
      return response.UploadId
    })
  const active = async (key: string, uploadId: string) =>
    guard(async () => {
      try {
        await client.send(new ListPartsCommand({ ...object(key), UploadId: uploadId, MaxParts: 1 }))
        return true
      } catch (error) {
        if (missing(error) && error instanceof Error && error.name === "NoSuchUpload") return false
        throw error
      }
    })
  const abort = (key: string, uploadId: string) =>
    guard(async () => {
      await client.send(new AbortMultipartUploadCommand({ ...object(key), UploadId: uploadId }))
    })
  const part = (key: string, uploadId: string | null, n: number, body: Buffer) =>
    guard(async () => {
      const data = { ...object(key), Body: body, ContentLength: body.length }
      if (uploadId === null) {
        await client.send(
          new PutObjectCommand({ ...data, ContentType: "application/octet-stream", IfNoneMatch: "*" }),
        )
        return "single"
      }
      const result = await client.send(new UploadPartCommand({ ...data, UploadId: uploadId, PartNumber: n }))
      if (!result.ETag) throw unavailable()
      return result.ETag
    })
  const complete = (key: string, uploadId: string, etags: readonly string[]) =>
    guard(async () => {
      await client.send(
        new CompleteMultipartUploadCommand({
          ...object(key),
          UploadId: uploadId,
          IfNoneMatch: "*",
          MultipartUpload: { Parts: etags.map((ETag, i) => ({ ETag, PartNumber: i + 1 })) },
        }),
      )
    })
  const read = (
    key: string,
    range?: { start: number; end: number; total: number },
    signal?: AbortSignal,
  ): Promise<Readable> =>
    guard(async () => {
      const requested = range ? range.start + "-" + range.end : undefined
      const { Body, ContentRange } = await client.send(
        new GetObjectCommand({ ...object(key), ...(requested ? { Range: "bytes=" + requested } : {}) }),
        signal ? { abortSignal: signal } : {},
      )
      if (!(Body instanceof Readable)) throw unavailable()
      if (range && ContentRange !== "bytes " + requested + "/" + range.total) {
        Body.destroy()
        throw unavailable()
      }
      return Body
    })
  const verify = (
    reservation: Pick<Reservation, "key"> & { intent: Pick<Reservation["intent"], "bytes" | "sha256"> },
  ) =>
    guard(async () => {
      const { key, intent } = reservation
      const sha = createHash("sha256")
      const stream = await read(key)
      let bytes = 0
      for await (const chunk of stream) {
        bytes += chunk.length
        sha.update(chunk)
      }
      if (bytes !== intent.bytes || sha.digest("hex") !== intent.sha256)
        throw fail("Integrity", "Stored bytes did not match this upload. No revision was published.")
    })
  const list = (cursor?: string) =>
    guard(async () => {
      const output = await client.send(
        new ListObjectsV2Command({
          Bucket,
          Prefix: "originals/",
          MaxKeys: 250,
          ...(cursor ? { ContinuationToken: cursor } : {}),
        }),
      )
      if (output.IsTruncated && !output.NextContinuationToken) throw unavailable()
      return {
        keys: (output.Contents ?? []).flatMap((o) => (o.Key ? [o.Key.slice("originals/".length)] : [])),
        next: output.NextContinuationToken,
      }
    })
  const empty = () =>
    guard(async () => {
      const files = await client.send(new ListObjectsV2Command({ Bucket, MaxKeys: 1 }))
      if (files.Contents?.length || files.IsTruncated) return false
      const pending = await client.send(new ListMultipartUploadsCommand({ Bucket, MaxUploads: 1 }))
      return !pending.Uploads?.length && !pending.IsTruncated
    })
  async function* multipart() {
    let KeyMarker: string | undefined, UploadIdMarker: string | undefined
    for (;;) {
      const output = await guard(() =>
        client.send(
          new ListMultipartUploadsCommand({
            Bucket,
            Prefix: "originals/",
            MaxUploads: 250,
            KeyMarker,
            UploadIdMarker,
          }),
        ),
      )
      for (const item of output.Uploads ?? [])
        if (item.Key && item.UploadId)
          yield { key: item.Key.slice("originals/".length), uploadId: item.UploadId }
      if (!output.IsTruncated) break
      if (
        !output.NextKeyMarker ||
        (KeyMarker === output.NextKeyMarker && UploadIdMarker === output.NextUploadIdMarker)
      )
        throw unavailable()
      KeyMarker = output.NextKeyMarker
      UploadIdMarker = output.NextUploadIdMarker
    }
  }
  return {
    initialize,
    check,
    exists,
    begin,
    active,
    abort,
    part,
    complete,
    read,
    verify,
    list,
    empty,
    multipart,
    close: () => client.destroy(),
  }
}
export type Objects = ReturnType<typeof makeObjects>
