CREATE TABLE `records` (
	`project` text NOT NULL,
	`id` text NOT NULL,
	`body` text NOT NULL,
	PRIMARY KEY(`project`, `id`)
);
