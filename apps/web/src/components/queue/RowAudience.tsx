import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueueRowView } from "@oneshot-gtm/shared-types";
import { toast } from "sonner";
import { api } from "../../api/client.ts";
import { readOnly } from "../../lib/readOnly.ts";
import { rowAudience } from "../../lib/rowAudience.ts";
import { Select } from "../primitives/Field.tsx";

/**
 * The case view's audience line: which one the row is in, what placed its
 * company there, and on a pending row a control to change it. A change drops
 * the offer and draft, which were written for the old one.
 */
export function RowAudience({ row }: { row: QueueRowView }) {
  const qc = useQueryClient();
  const setup = useQuery({ queryKey: ["setup"], queryFn: () => api.setupStatus() });
  const audiences = setup.data?.cfg.audiences ?? [];
  const { id, name, evidence } = rowAudience(row.payload, audiences);
  const change = useMutation({
    mutationFn: (audience: string | null) => api.setQueueAudience(row.id, audience),
    onSuccess: () => {
      toast.success("Audience changed. Regenerate to write its draft.");
      void qc.invalidateQueries({ queryKey: ["queue"] });
    },
    onError: (err: Error) => toast.error(err.message),
  });
  if (audiences.length === 0 && !id) return null;
  return (
    <div className="flex flex-col gap-1 text-[12.5px] leading-5 text-ink-muted">
      <div className="flex items-center gap-2">
        <span>Audience</span>
        {row.status === "pending" && audiences.length > 0 ? (
          <Select
            aria-label="Audience"
            className="max-w-[260px]"
            value={id ?? ""}
            disabled={change.isPending || row.isSending}
            onChange={(e) => change.mutate(e.target.value || null)}
            {...readOnly}
          >
            <option value="">None</option>
            {id && !audiences.some((a) => a.id === id) && (
              <option value={id}>{id} (removed)</option>
            )}
            {audiences.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </Select>
        ) : (
          <span className="text-ink-cream-2">{name ?? "None"}</span>
        )}
      </div>
      {evidence && <span>Company: {evidence}</span>}
    </div>
  );
}
