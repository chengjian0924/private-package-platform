import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../db/database.service';
import { nowIso } from '../common/http.util';

@Injectable()
export class TelemetryService {
  constructor(private readonly db: DatabaseService) {}

  record(eventName: string, payload: Record<string, unknown>, traceId?: string | null): void {
    this.db.run(
      `INSERT INTO telemetry_events (event_name, schema_version, payload, trace_id, occurred_at) VALUES (?,?,?,?,?)`,
      eventName,
      '1.0',
      JSON.stringify(payload ?? {}),
      traceId ?? null,
      nowIso(),
    );
  }
}
