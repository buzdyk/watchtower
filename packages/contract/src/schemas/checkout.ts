import { z } from "zod";
import { INT4_MAX, Timestamp } from "./base.ts";

// --- Checkout ----------------------------------------------------------------

// The result of the last update of the primary checkout of the runner (ADR 0013). updated and current
// leave the checkout at origin/<base>. skipped leaves it as it is, and reason says why.
export const CheckoutUpdateStatus = z.enum(["updated", "current", "skipped"]);

export const ReportCheckout = z.object({
  status: CheckoutUpdateStatus,
  // The branch that the checkout follows, for example main.
  base: z.string().min(1),
  // HEAD of the checkout after the update. Null when git could not read it.
  commit: z.string().min(1).nullable(),
  // The commits of origin/<base> that HEAD does not have, as of the fetch of this update. Null when the
  // fetch failed or git could not count them.
  behind: z.number().int().nonnegative().max(INT4_MAX).nullable(),
  // Why the update was skipped. Null when it was not.
  reason: z.string().min(1).nullable(),
});

// The API sets reportedAt with its own clock.
export const CheckoutReport = ReportCheckout.extend({ reportedAt: Timestamp });

// Null before the first report. The runner reports after each update, so an old report tells a reader
// that the runner does not check the checkout.
export const CheckoutState = z.object({ report: CheckoutReport.nullable() });

// --- Disk --------------------------------------------------------------------

// The free space of one disk of the runner, as statfs gives it for a path on the disk.
export const DiskSpace = z.object({
  // A path on the disk, for example /var/lib/docker.
  path: z.string().min(1),
  // The bytes that the runner can use, and the size of the disk. Null when the runner could not read the disk.
  free: z.number().int().nonnegative().nullable(),
  size: z.number().int().nonnegative().nullable(),
  // Why the runner could not read the disk. Null when it could.
  error: z.string().min(1).nullable(),
});

// The last check of the disks of the runner. Below minFree on one disk, the runner claims no run and
// resumes no run, and held is true. A disk that the runner could not read holds no run (WT-247).
export const ReportDisk = z.object({
  minFree: z.number().int().nonnegative(),
  disks: z.array(DiskSpace).min(1),
  held: z.boolean(),
});

// The API sets reportedAt with its own clock.
export const DiskReport = ReportDisk.extend({ reportedAt: Timestamp });

// Null before the first report. The runner reports once each minute, so an old report tells a reader that
// the runner does not check the disks.
export const DiskState = z.object({ report: DiskReport.nullable() });

export type CheckoutUpdateStatus = z.infer<typeof CheckoutUpdateStatus>;
export type ReportCheckout = z.infer<typeof ReportCheckout>;
export type CheckoutReport = z.infer<typeof CheckoutReport>;
export type CheckoutState = z.infer<typeof CheckoutState>;
export type DiskSpace = z.infer<typeof DiskSpace>;
export type ReportDisk = z.infer<typeof ReportDisk>;
export type DiskReport = z.infer<typeof DiskReport>;
export type DiskState = z.infer<typeof DiskState>;
