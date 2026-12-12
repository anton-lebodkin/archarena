export type Row = Record<string, SqlStorageValue>;

/** A query function over a Durable Object's SQLite: rows of one statement, with `?` placeholders. */
export const rows =
  (db: SqlStorage) =>
  <T extends Row = Row>(query: string, ...params: SqlStorageValue[]): T[] =>
    db.exec<T>(query, ...params).toArray();
