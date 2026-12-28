import { Schema } from "effect";

export const actorRegistry = (config: string | undefined) => {
  const values = Schema.decodeUnknownSync(Schema.Array(Schema.String))(
    JSON.parse(config ?? "null"),
  );
  if (
    values.length !== 3 ||
    new Set(values).size !== values.length ||
    values.some((value) => !/^[a-zA-Z0-9._-]{1,64}$/u.test(value) || value === "intruder")
  ) {
    throw new TypeError("Invalid actor registry");
  }
  return values;
};
