import { readFileSync } from "node:fs"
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
  type S3ClientConfig,
  S3ServiceException,
  UploadPartCommand,
} from "@aws-sdk/client-s3"
import { Effect, Layer, Redacted } from "effect"
import { fail } from "../errors.ts"
import type { NetworkStore } from "./config.ts"
import { fromAdapter, ObjectStore, type ObjectAdapter } from "./contract.ts"

const missing = (error: unknown) =>
  error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404
const invalidResponse = () => fail("StoreUnavailable", "Unexpected response from the object store.")

function endpointOptions(config: NetworkStore) {
  switch (config.adapter) {
    case "s3":
      return { region: config.region, forcePathStyle: false }
    case "r2": {
      const account = config.accountId + (config.jurisdiction ? "." + config.jurisdiction : "")
      return {
        region: "auto",
        endpoint: "https://" + account + ".r2.cloudflarestorage.com",
        forcePathStyle: true,
      }
    }
    case "seaweedfs":
      return { endpoint: config.endpoint, region: "us-east-1", forcePathStyle: true }
    case "s3-compatible":
      return {
        endpoint: config.endpoint,
        region: config.region ?? "us-east-1",
        forcePathStyle: config.forcePathStyle ?? true,
      }
  }
}

function clientOptions(config: NetworkStore): S3ClientConfig {
  return {
    ...endpointOptions(config),
    ignoreConfiguredEndpointUrls: true,
    ...(config.accessKeyId && config.secretAccessKey
      ? {
          credentials: {
            accessKeyId: Redacted.value(config.accessKeyId),
            secretAccessKey: Redacted.value(config.secretAccessKey),
            ...(config.sessionToken ? { sessionToken: Redacted.value(config.sessionToken) } : {}),
          },
        }
      : {}),
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    maxAttempts: 1,
    followRegionRedirects: false,
    expectContinueHeader: false,
    requestHandler: {
      connectionTimeout: 10000,
      requestTimeout: 120000,
      throwOnRequestTimeout: true,
      ...("ca" in config && config.ca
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
  }
}

function s3Adapter(client: S3Client, config: NetworkStore): ObjectAdapter {
  const Bucket = config.bucket
  const prefix = "originals/"
  const object = (key: string) => ({ Bucket, Key: prefix + key })
  const check = async () => {
    await client.send(new HeadBucketCommand({ Bucket }))
  }
  return {
    check,
    async initialize() {
      try {
        await check()
      } catch (error) {
        if (config.adapter !== "seaweedfs" || !missing(error)) throw error
        await client.send(new CreateBucketCommand({ Bucket }))
        await check()
      }
    },
    async empty() {
      const files = await client.send(new ListObjectsV2Command({ Bucket, MaxKeys: 1 }))
      if (files.Contents?.length || files.IsTruncated) return false
      const pending = await client.send(new ListMultipartUploadsCommand({ Bucket, MaxUploads: 1 }))
      return !pending.Uploads?.length && !pending.IsTruncated
    },
    async exists(key) {
      try {
        await client.send(new HeadObjectCommand(object(key)))
        return true
      } catch (error) {
        if (missing(error)) return false
        throw error
      }
    },
    async begin(key) {
      const response = await client.send(
        new CreateMultipartUploadCommand({ ...object(key), ContentType: "application/octet-stream" }),
      )
      if (!response.UploadId) throw invalidResponse()
      return response.UploadId
    },
    async active(key, uploadId) {
      try {
        await client.send(new ListPartsCommand({ ...object(key), UploadId: uploadId, MaxParts: 1 }))
        return true
      } catch (error) {
        if (missing(error) && error instanceof Error && error.name === "NoSuchUpload") return false
        throw error
      }
    },
    async abort(key, uploadId) {
      await client.send(new AbortMultipartUploadCommand({ ...object(key), UploadId: uploadId }))
    },
    async part(key, uploadId, n, body) {
      const data = { ...object(key), Body: body, ContentLength: body.length }
      if (uploadId === null) {
        await client.send(
          new PutObjectCommand({ ...data, ContentType: "application/octet-stream", IfNoneMatch: "*" }),
        )
        return "single"
      }
      const result = await client.send(new UploadPartCommand({ ...data, UploadId: uploadId, PartNumber: n }))
      if (!result.ETag) throw invalidResponse()
      return result.ETag
    },
    async complete(key, uploadId, tags) {
      await client.send(
        new CompleteMultipartUploadCommand({
          ...object(key),
          UploadId: uploadId,
          IfNoneMatch: "*",
          MultipartUpload: { Parts: tags.map((ETag, i) => ({ ETag, PartNumber: i + 1 })) },
        }),
      )
    },
    async read(key, range, signal) {
      const requested = range ? range.start + "-" + range.end : undefined
      const { Body, ContentRange } = await client.send(
        new GetObjectCommand({ ...object(key), ...(requested ? { Range: "bytes=" + requested } : {}) }),
        signal ? { abortSignal: signal } : {},
      )
      if (!(Body instanceof Readable)) throw invalidResponse()
      if (range && ContentRange !== "bytes " + requested + "/" + range.total) {
        Body.destroy()
        throw invalidResponse()
      }
      return Body
    },
    async *keys() {
      let cursor: string | undefined
      for (;;) {
        const page = await client.send(
          new ListObjectsV2Command({
            Bucket,
            Prefix: prefix,
            MaxKeys: 250,
            ...(cursor ? { ContinuationToken: cursor } : {}),
          }),
        )
        for (const item of page.Contents ?? []) {
          if (!item.Key?.startsWith(prefix)) throw invalidResponse()
          yield item.Key.slice(prefix.length)
        }
        if (!page.IsTruncated) return
        if (!page.NextContinuationToken || page.NextContinuationToken === cursor) throw invalidResponse()
        cursor = page.NextContinuationToken
      }
    },
    async *multipart() {
      let KeyMarker: string | undefined, UploadIdMarker: string | undefined
      for (;;) {
        const output = await client.send(
          new ListMultipartUploadsCommand({
            Bucket,
            Prefix: prefix,
            MaxUploads: 250,
            KeyMarker,
            UploadIdMarker,
          }),
        )
        for (const item of output.Uploads ?? []) {
          if (!item.Key?.startsWith(prefix) || !item.UploadId) throw invalidResponse()
          yield { key: item.Key.slice(prefix.length), uploadId: item.UploadId }
        }
        if (!output.IsTruncated) return
        if (
          !output.NextKeyMarker ||
          (KeyMarker === output.NextKeyMarker && UploadIdMarker === output.NextUploadIdMarker)
        )
          throw invalidResponse()
        KeyMarker = output.NextKeyMarker
        UploadIdMarker = output.NextUploadIdMarker
      }
    },
  }
}

export const s3Layer = (config: NetworkStore, handler?: S3ClientConfig["requestHandler"]) =>
  Layer.effect(
    ObjectStore,
    Effect.gen(function* () {
      const client = yield* Effect.acquireRelease(
        Effect.try({
          try: () =>
            new S3Client({ ...clientOptions(config), ...(handler ? { requestHandler: handler } : {}) }),
          catch: () => fail("Configuration", "Check the server storage settings and TLS certificate."),
        }),
        (client) => Effect.sync(() => client.destroy()),
      )
      const options = endpointOptions(config)
      return ObjectStore.of(
        fromAdapter(
          config.adapter,
          [options.endpoint ?? options.region, config.bucket],
          s3Adapter(client, config),
        ),
      )
    }),
  )
