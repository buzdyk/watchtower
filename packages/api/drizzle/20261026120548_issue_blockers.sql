CREATE TABLE `issue_blockers` (
	`issue` text NOT NULL,
	`blocker` text NOT NULL,
	`status` text NOT NULL,
	`closed_at` text,
	PRIMARY KEY(`issue`, `blocker`)
);
