// Ported from backend/constants/permissions.js
export const PERMISSIONS = {
  PROFILE_VIEW: 'profile.view',
  PROFILE_UPDATE: 'profile.update',
  MANIFEST_VIEW_TODAY: 'manifest.view_today',
  MANIFEST_VIEW_HISTORY: 'manifest.view_history',
  MANIFEST_UPDATE: 'manifest.update',
  DELIVERY_BOARD_VIEW: 'delivery_board.view',
  DELIVERY_FULFILL: 'delivery.fulfill',
  DELIVERY_INSTANT: 'delivery.instant',
  DELIVERY_CORRECT: 'delivery.correct',
  DELIVERY_RESCHEDULE: 'delivery.reschedule',
  DELIVERY_CANCEL: 'delivery.cancel',
  DELIVERY_CONFIRM: 'delivery.confirm',
  COLLECTION_RECORD: 'collection.record',
  COLLECTION_VIEW_HISTORY: 'collection.view_history',
  CUSTOMER_VIEW_BASIC: 'customer.view_basic',
  AREA_VIEW: 'area.view',
} as const;

export type PermissionKey = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

export const ALL_PERMISSIONS: string[] = Object.values(PERMISSIONS);

export const PERMISSION_META: Record<string, { label: string; group: string }> = {
  'profile.view': { label: 'View profile', group: 'Profile' },
  'profile.update': { label: 'Update profile', group: 'Profile' },
  'manifest.view_today': { label: "View today's manifest", group: 'Manifest' },
  'manifest.view_history': { label: 'View manifest history', group: 'Manifest' },
  'manifest.update': { label: 'Update manifest entries', group: 'Manifest' },
  'delivery_board.view': { label: 'View delivery board', group: 'Deliveries' },
  'delivery.fulfill': { label: 'Fulfill assigned deliveries', group: 'Deliveries' },
  'delivery.instant': { label: 'Create instant deliveries', group: 'Deliveries' },
  'delivery.correct': { label: 'Correct delivery outcomes', group: 'Deliveries' },
  'delivery.reschedule': { label: 'Reschedule deliveries', group: 'Deliveries' },
  'delivery.cancel': { label: 'Cancel deliveries', group: 'Deliveries' },
  'delivery.confirm': { label: 'Bulk confirm deliveries', group: 'Deliveries' },
  'collection.record': { label: 'Collect payments for assigned deliveries', group: 'Collections' },
  'collection.view_history': { label: 'View collection history', group: 'Collections' },
  'customer.view_basic': { label: 'View basic customer info', group: 'Customers' },
  'area.view': { label: 'View areas', group: 'Areas' },
};

// Sensitive delivery actions must be explicitly granted by an administrator.
const DEFAULT_OPERATIONAL_PERMISSIONS = ALL_PERMISSIONS.filter((key) => !key.startsWith('delivery.') || key === PERMISSIONS.DELIVERY_FULFILL);

export const DEFAULT_ROLE_PERMISSIONS: Record<string, string[]> = {
  agent: [...DEFAULT_OPERATIONAL_PERMISSIONS],
  delivery: [...DEFAULT_OPERATIONAL_PERMISSIONS],
  delivery_partner: [...DEFAULT_OPERATIONAL_PERMISSIONS],
};

export const DELIVERY_ROLES = new Set(['agent', 'delivery', 'delivery_partner']);

// Existing tenants persisted the legacy defaults (which lacked the new
// delivery.* keys) as role_permissions rows. This versioned migration appends
// only non-sensitive operational defaults once per tenant; explicit grants for
// sensitive capabilities are never backfilled.
export const PERMISSION_BACKFILL_VERSION = 1;
export const PERMISSION_BACKFILL_ADDITIONS: readonly string[] = [PERMISSIONS.DELIVERY_FULFILL];
