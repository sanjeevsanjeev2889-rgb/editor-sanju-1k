import { integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const galleryPhotos = pgTable('gallery_photos', {
  id: uuid().primaryKey(),
  album: text().notNull(),
  name: text().notNull(),
  type: text().notNull(),
  w: integer().notNull(),
  h: integer().notNull(),
  bytes: integer(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});
