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
    const raw = object(v.preferences !== undefined ? v.preferences : v);
    // Старые запросы могли не указывать аккаунт, но для замеров (включая удаление) он обязателен.
    if ((v.accountId !== undefined || raw.leverMeasurements !== undefined) && v.accountId !== this.accountId) {
      throw new AuthError("Аккаунт изменился. Обнови страницу.", 401);
    }
    let preferences: UserPreferencesPayload;
    try {
      preferences = UserPreferences.normalize(raw);
    } catch (e) {
      throw new InputError(e instanceof Error ? e.message : "Проверь настройки зала");
    }
    if (raw.leverMeasurements != null && (!preferences.leverMeasurements ||
        Object.keys(raw.leverMeasurements).length !== Object.keys(preferences.leverMeasurements).length)) {
      throw new InputError("Проверь замеры рычагов и голеностопа");
    }
    const now = Date.now();
    // json_insert заполняет только отсутствующий ключ. JSON null уже задан и означает удаление.
    // Решаем это в самом UPSERT, чтобы старый клиент не затёр параллельную запись замеров.
    const saved = await this.db
      .prepare(
        `INSERT INTO user_preferences (user_id, payload, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           payload = CASE WHEN json_type(user_preferences.payload, '$.leverMeasurements') IS NULL
             THEN excluded.payload
             ELSE json_insert(excluded.payload, '$.leverMeasurements', json_extract(user_preferences.payload, '$.leverMeasurements'))
           END,
           updated_at = excluded.updated_at
         RETURNING payload`,
      )
      .bind(this.accountId, JSON.stringify(preferences), now)
      .first<Pick<Row, "payload">>();
    if (!saved) throw new Error("Не удалось записать настройки зала");
    return {
      accountId: this.accountId,
      preferences: UserPreferences.normalize(JSON.parse(saved.payload)),
      updatedAt: now,
    };
  }
}
