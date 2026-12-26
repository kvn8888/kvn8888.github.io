DROP VIEW IF EXISTS job_review_queue_v1;

DROP VIEW IF EXISTS job_submission_routes_v1;

DROP VIEW IF EXISTS job_application_routes_v1;

DROP VIEW IF EXISTS job_collection_routes_v1;

DROP VIEW IF EXISTS job_application_links_v1;

DROP VIEW IF EXISTS job_source_aliases_v1;

DROP INDEX IF EXISTS idx_jr1_collection_ats;

DROP INDEX IF EXISTS idx_jr1_app_ats;

DROP INDEX IF EXISTS idx_jr1_app_source;

DROP INDEX IF EXISTS idx_jr1_priority;

DROP INDEX IF EXISTS idx_jr1_active_queue;

DROP INDEX IF EXISTS idx_jr1_links;

DROP INDEX IF EXISTS idx_jr1_aliases;

DROP INDEX IF EXISTS idx_jr1_source_url;

DROP INDEX IF EXISTS idx_jr1_applied_date;

DROP INDEX IF EXISTS idx_jr1_app_collection;

DROP INDEX IF EXISTS idx_jr1_app_url;

DROP INDEX IF EXISTS idx_jr1_app_external;
