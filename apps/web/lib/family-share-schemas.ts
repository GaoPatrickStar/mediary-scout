import { z } from "zod";
import { familyId, familyVersion } from "./family-share-http";
export const createMemberSchema = z.strictObject({
  username: z.string().min(2).max(128).refine(v => v === v.trim() && !/[\x00-\x1f\x7f]/.test(v)),
  password: z.string().min(6).max(1024),
});
export const memberStatusSchema = z.strictObject({ isDisabled: z.boolean() });
export const grantSchema = z.union([
  z.strictObject({ storageId: familyId, memberId: familyId, expectedGrantVersion: familyVersion.nullable() }),
  z.strictObject({ storageId: familyId, hubUserId: familyId, expectedGrantVersion: familyVersion.nullable() }),
]);
export const revokeSchema = z.strictObject({ expectedGrantVersion: familyVersion });
