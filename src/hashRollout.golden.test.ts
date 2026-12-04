import { describe, expect, it } from "vitest";
import { getBucket } from "./hashRollout.js";

// The same table lives in the app and in the SDK. If it fails in one of them, the two no
// longer put a user into the same bucket.
const GOLDEN: [userKey: string, flagKey: string, bucket: number][] = [
  ["user-42", "new-checkout", 14],
  ["user-1", "new_checkout", 73],
  ["alice@example.com", "dark-mode", 28],
  ["Валентин", "new_checkout", 95],
  ["", "flag", 71],
];

describe("rollout golden values", () => {
  it.each(GOLDEN)("%j + %j -> bucket %i", (userKey, flagKey, bucket) => {
    expect(getBucket(userKey, flagKey)).toBe(bucket);
  });
});
