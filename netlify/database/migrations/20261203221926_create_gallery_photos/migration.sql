CREATE TABLE "gallery_photos" (
	"id" uuid PRIMARY KEY,
	"album" text NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"w" integer NOT NULL,
	"h" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
