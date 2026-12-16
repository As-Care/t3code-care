import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as HttpClientError from "effect/http/HttpClientError";
import type { HttpClientResponse } from "effect/http";

export const readQuotaBody = Effect.fn("readQuotaBody")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  let bytes = 0;
  return yield* response.stream.pipe(
    Stream.mapEffect((chunk) => {
      bytes += chunk.byteLength;
      return bytes > 1024 * 1024
        ? Effect.fail(
            new HttpClientError.DecodeError({
              request: response.request,
              response,
              description: "HTTP quota response exceeds 1 MiB.",
            }),
          )
        : Effect.succeed(chunk);
    }),
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (text, chunk) => text + chunk,
    ),
  );
});
