import { Schema } from "effect";
import type { Redacted } from "effect";

const TrimmedNonEmptyString = Schema.String.pipe(
  Schema.check(Schema.isTrimmed(), Schema.isNonEmpty()),
);

export const TescoAuthorizationValue = TrimmedNonEmptyString.pipe(
  Schema.check(Schema.isPattern(/^Bearer \S+$/u)),
  Schema.brand("TescoAuthorization"),
);
export type BearerAuthorization = typeof TescoAuthorizationValue.Type;
export type TescoAuthorization = Redacted.Redacted<BearerAuthorization>;

export const OAuthTokenExpiryEpochMs = Schema.Int.pipe(
  Schema.check(Schema.isGreaterThanOrEqualTo(0)),
  Schema.brand("OAuthTokenExpiryEpochMs"),
);
export type OAuthTokenExpiryEpochMsValue = typeof OAuthTokenExpiryEpochMs.Type;

export const OAuthTokensExpiryTime = Schema.Struct({
  AccessToken: OAuthTokenExpiryEpochMs,
  RefreshToken: OAuthTokenExpiryEpochMs,
});
export type OAuthTokensExpiryTimeValue = typeof OAuthTokensExpiryTime.Type;
