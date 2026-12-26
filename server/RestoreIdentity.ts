import { legacyWorkoutId, workoutAliases } from "@tyaga-app/core/domain/WorkoutIdentity";

// A backup is a baseline, not a new edit made at the instant of restore. The
// first genuine edit (or deletion) on either peer has priority over the file.
export const RESTORE_BASELINE = "1970-01-01T00:00:00.000Z";
// Undo can retract a replicated baseline but cannot delete an original on a
// peer not yet seen by this installation.
export const RESTORE_UNDO = "1970-01-01T00:00:00.001Z";

/** No owner/aliases supplied in the file or by the client are authoritative. */
export async function ownerWorkoutAliases(db: D1Database, owner: string, ids: string[]) {
  if (!ids.length) return new Map<string, string>();
  // Look up only legacy rows in the normal case. Reversing an imported hash
  // needs the verified owner's source IDs, not payloads or other accounts.
  const reverse = ids.some(id => legacyWorkoutId.test(id));
  const query = db.prepare(`SELECT id FROM workouts WHERE owner_id=? ${reverse ? "" : "AND id GLOB 'import:*'"} ORDER BY id`);
  const rows = (await query.bind(owner).all<{id: string}>()).results;
  const aliases = await workoutAliases(ids, rows.map(row => row.id));
  if (!reverse && aliases.size) {
    // If both copies predate this fix, prefer an exact match; don't delete or
    // rewrite either of the pre-existing rows to resolve the ambiguity.
    const exact = await db.prepare("SELECT id FROM workouts WHERE owner_id=? AND id IN (SELECT value FROM json_each(?))")
      .bind(owner, JSON.stringify(ids)).all<{id: string}>();
    for (const { id } of exact.results) aliases.delete(id);
  }
  return aliases;
}
