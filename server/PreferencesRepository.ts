import { UserPreferences, type UserPreferencesPayload } from "@tyaga-app/core/domain/UserPreferences";
import { AuthError } from "./AccountService";
import { InputError, object } from "./validation";

type Row = {
  user_id: string;
  payload: string;
  updated_at: number;
};

/** D1 persistence for account-scoped gym preferences (inventory, notes, supplements, DOTS targets, longLevers). */
export class PreferencesRepository {
  constructor(
    private db: D1Database,
    private accountId: string,
  ) {}

  async read(): Promise<{
    accountId: string;
    preferences: UserPreferencesPayload | null;
    updatedAt: number | null;
  }> {
    const row = await this.db
      .prepare("SELECT * FROM user_preferences WHERE user_id = ?")
      .bind(this.accountId)
      .first<Row>();
    if (!row) {
      return { accountId: this.accountId, preferences: null, updatedAt: null };
    }
    const parsed = UserPreferences.normalize(JSON.parse(row.payload));
    return {
      accountId: this.accountId,
      preferences: parsed,
      updatedAt: row.updated_at,
    };
  }

  async save(input: unknown): Promise<{
    accountId: string;
    preferences: UserPreferencesPayload;
    updatedAt: number;
  }> {
    const v = object(input);
    if (v.accountId !== undefined && v.accountId !== this.accountId) {
      throw new AuthError("Аккаунт изменился. Обнови страницу.", 401);
    }
    let preferences: UserPreferencesPayload;
    try {
      preferences = UserPreferences.normalize(v.preferences !== undefined ? v.preferences : v);
    } catch (e) {
      throw new InputError(e instanceof Error ? e.message : "Проверь настройки зала");
    }
    const now = Date.now();
    await this.db
      .prepare(
        `INSERT INTO user_preferences (user_id, payload, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           payload = excluded.payload,
           updated_at = excluded.updated_at`,
      )
      .bind(this.accountId, JSON.stringify(preferences), now)
      .run();

    return {
      accountId: this.accountId,
      preferences,
      updatedAt: now,
    };
  }
}
