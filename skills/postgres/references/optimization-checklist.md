---
title: Database Optimization Checklist
description: Optimize checklist
tags: postgres, optimization, indexes, partitioning, maintenance
---

# Optimization Checklist

When optimizing performance, check the following:

- Look for unused indexes (0 scans; exclude unique/primary indexes and verify stats age first)
- Look for duplicate and invalid indexes
- Look for foreign key columns without an index
- Look for indexes on low-cardinality columns alone (booleans, tiny enums)
- Verify RLS policy predicates are indexed and wrap context lookups in `(SELECT ...)`
- Confirm no session-level `SET` or SQL-level `PREPARE` runs on the pooled port (6432)
- Archive audit/log tables >10GB
- Review tables >100GB (or >20M rows) for partitioning; >50GB (or >10M rows) for time-series/logs — thresholds in `partitioning.md`
- Verify all extensions are supported
- Check for circular foreign key dependencies
- Consider alternatives to UUID primary keys for large tables
- Configure connection pooling for OLTP workloads
- **Always confirm with a human before removing any indexes, dropping partitions, archiving tables, or performing other destructive actions**
