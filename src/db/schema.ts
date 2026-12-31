import { sql } from 'drizzle-orm';
import { bigint, boolean, date, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

// Milliseconds, so a page cursor made from a JavaScript date matches its row exactly.
const at = (name: string) => timestamp(name, { withTimezone: true, precision: 3 });
const minor = (name: string) => bigint(name, { mode: 'bigint' });
const ITEM = ['item', 'tax', 'tip', 'discount'] as const;
const ROLE = ['owner', 'write', 'read'] as const;

// ---- Accounts --------------------------------------------------------------
/** An account has an email address, a phone number, or both. Either one signs in to the same account. */
export const users = pgTable('users', {
  id: uuid('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').unique(), // always lower case
  emailVerifiedAt: at('email_verified_at'),
  phone: text('phone').unique(), // international form, set only after its code was checked
  passwordHash: text('password_hash'),
  googleId: text('google_id').unique(),
  defaultCurrency: text('default_currency').notNull().default('INR'),
  locale: text('locale').notNull().default('en-IN'),
  timezone: text('timezone').notNull().default('Asia/Kolkata'),
  upiId: text('upi_id'),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
}, (t) => [index('users_created').on(t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst())]);

/** One row for each signed-in device. Refresh tokens are signed, not stored: `counter` says which one is current. */
export const sessions = pgTable('sessions', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  counter: integer('counter').notNull().default(0),
  rotatedAt: at('rotated_at').notNull().defaultNow(),
  label: text('label').notNull().default('Unknown device'),
  createdAt: at('created_at').notNull().defaultNow(),
  lastUsedAt: at('last_used_at').notNull().defaultNow(),
  expiresAt: at('expires_at').notNull(),
}, (t) => [index('sessions_user').on(t.userId), index('sessions_expiry').on(t.expiresAt)]);

/** A phone that shows notifications. It belongs to one signed-in device, so signing out ends it. */
export const pushTokens = pgTable('push_tokens', {
  token: text('token').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  sessionId: uuid('session_id').notNull().references(() => sessions.id, { onDelete: 'cascade' }),
  /** The language chosen on that phone. */
  language: text('language').notNull().default('en'),
  createdAt: at('created_at').notNull().defaultNow(),
}, (t) => [index('push_tokens_user').on(t.userId), index('push_tokens_session').on(t.sessionId)]);

/** A code sent to a phone. The messaging service makes and checks the code itself. */
export const otpChallenges = pgTable('otp_challenges', {
  id: uuid('id').primaryKey(),
  phone: text('phone').notNull(),
  purpose: text('purpose', { enum: ['login', 'link', 'delete'] }).notNull(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
  providerId: text('provider_id').notNull(),
  usedAt: at('used_at'),
  createdAt: at('created_at').notNull().defaultNow(),
  expiresAt: at('expires_at').notNull(),
}, (t) => [index('otp_expiry').on(t.expiresAt), index('otp_user').on(t.userId)]);

/** Links sent by email. Only the hash of a link's token is kept. */
export const emailTokens = pgTable('email_tokens', {
  tokenHash: text('token_hash').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: at('expires_at').notNull(),
  createdAt: at('created_at').notNull().defaultNow(),
}, (t) => [index('email_tokens_user').on(t.userId)]);

/** Counts tries across every server process. */
export const attempts = pgTable('attempts', {
  key: text('key').primaryKey(),
  count: integer('count').notNull(),
  resetsAt: at('resets_at').notNull(),
});

/** What is left of a deleted account: its ID and two dates. Nexus reads it to stop counting the user. */
export const deletedUsers = pgTable('deleted_users', {
  userId: uuid('user_id').primaryKey(),
  registeredAt: at('registered_at').notNull(),
  deletedAt: at('deleted_at').notNull().defaultNow(),
  deletedBy: text('deleted_by', { enum: ['self', 'admin'] }).notNull(),
}, (t) => [index('deleted_users_date').on(t.deletedAt.desc().nullsFirst())]);

// ---- Groups ----------------------------------------------------------------
export const groups = pgTable('groups', {
  id: uuid('id').primaryKey(),
  name: text('name').notNull(),
  type: text('type', { enum: ['home', 'trip', 'couple', 'event', 'other'] }).notNull(),
  currency: text('currency').notNull(),
  color: text('color').notNull(),
  photoId: uuid('photo_id'), // the attachment shown as the group's picture
  timezone: text('timezone').notNull().default('Asia/Kolkata'), // decides when a future-dated expense starts to count
  simplifyDebts: boolean('simplify_debts').notNull().default(false),
  hidden: boolean('hidden').notNull().default(false), // the two-person group behind a friend
  defaultSplit: jsonb('default_split'),
  publicTokenHash: text('public_token_hash').unique(),
  joinCode: text('join_code').unique(), // the group's ID, for asking to join
  expenseCount: integer('expense_count').notNull().default(0),
  lastExpenseOn: date('last_expense_on'),
  archivedAt: at('archived_at'), // not used any more: each member archives a group for themselves. Kept so the version before can still run
  createdBy: uuid('created_by'),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
  version: integer('version').notNull().default(1),
  deletedAt: at('deleted_at'),
});

export const members = pgTable('members', {
  id: uuid('id').primaryKey(),
  groupId: uuid('group_id').notNull().references(() => groups.id),
  userId: uuid('user_id'),
  friendId: uuid('friend_id'),
  name: text('name').notNull(),
  email: text('email'),
  phone: text('phone'),
  upiId: text('upi_id'),
  defaultWeight: integer('default_weight').notNull().default(1000),
  role: text('role', { enum: ROLE }).notNull().default('write'),
  active: boolean('active').notNull().default(true),
  remindersEnabled: boolean('reminders_enabled').notNull().default(true),
  remindedOn: date('reminded_on'), // the last automatic reminder
  archivedAt: at('archived_at'), // this person put the group in their archive. Nobody else sees that
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
  version: integer('version').notNull().default(1),
}, (t) => [
  index('members_group').on(t.groupId),
  uniqueIndex('members_group_user').on(t.groupId, t.userId).where(sql`user_id is not null`),
  index('members_user').on(t.userId).where(sql`user_id is not null`),
  index('members_friend').on(t.friendId).where(sql`friend_id is not null`),
]);

/**
 * Running totals. They change in the same transaction as the expense that changes them, by the difference it
 * makes, so reading a balance never means reading a group's whole history.
 */
export const groupBalances = pgTable('group_balances', {
  groupId: uuid('group_id').notNull().references(() => groups.id),
  currency: text('currency').notNull(),
  memberId: uuid('member_id').notNull().references(() => members.id),
  amountMinor: minor('amount_minor').notNull(),
}, (t) => [primaryKey({ columns: [t.groupId, t.currency, t.memberId] }), index('group_balances_member').on(t.memberId)]);
/** Who owes whom without simplifying. `low_id` sorts before `high_id`; above zero means low owes high. */
export const groupPairs = pgTable('group_pairs', {
  groupId: uuid('group_id').notNull().references(() => groups.id),
  currency: text('currency').notNull(),
  lowId: uuid('low_id').notNull().references(() => members.id),
  highId: uuid('high_id').notNull().references(() => members.id),
  lowOwes: minor('low_owes').notNull(),
}, (t) => [primaryKey({ columns: [t.groupId, t.currency, t.lowId, t.highId] }), index('group_pairs_low').on(t.lowId), index('group_pairs_high').on(t.highId)]);

export const categories = pgTable('categories', {
  id: uuid('id').primaryKey(),
  groupId: uuid('group_id').references(() => groups.id), // null: built in
  key: text('key').notNull(),
  name: text('name').notNull(),
  icon: text('icon').notNull(),
  color: text('color').notNull(),
  deletedAt: at('deleted_at'),
}, (t) => [index('categories_group').on(t.groupId)]);

// ---- Expenses --------------------------------------------------------------
export const expenses = pgTable('expenses', {
  id: uuid('id').primaryKey(),
  groupId: uuid('group_id').notNull().references(() => groups.id),
  kind: text('kind', { enum: ['expense', 'income', 'transfer'] }).notNull(),
  description: text('description').notNull(),
  categoryId: uuid('category_id').references(() => categories.id),
  amountMinor: minor('amount_minor').notNull(),
  currency: text('currency').notNull(),
  rate: text('rate'),
  rateDate: date('rate_date'),
  rateSource: text('rate_source'),
  splitType: text('split_type', { enum: ['equal', 'exact', 'percent', 'shares', 'adjustment', 'itemized'] }).notNull(),
  occurredOn: date('occurred_on').notNull(),
  notes: text('notes'),
  parts: jsonb('parts').notNull().default([]), // tip and tax on top of a split that is not itemized
  entryMode: text('entry_mode', { enum: ['total', 'parts'] }).notNull().default('total'),
  batchId: uuid('batch_id'),
  importKey: text('import_key'),
  counted: boolean('counted').notNull().default(true), // false until a future date arrives
  countedCurrency: text('counted_currency').notNull(), // the currency it counts in, and the amount there, for totals
  countedMinor: minor('counted_minor').notNull(),
  recurringRuleId: uuid('recurring_rule_id'),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
  version: integer('version').notNull().default(1),
  deletedAt: at('deleted_at'),
}, (t) => [
  index('expenses_feed').on(t.groupId, t.occurredOn.desc().nullsFirst(), t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst()).where(sql`deleted_at is null`),
  index('expenses_group').on(t.groupId, t.id), // includes deleted ones, for converting a group and deleting an account
  index('expenses_upcoming').on(t.occurredOn).where(sql`not counted and deleted_at is null`),
  index('expenses_batch').on(t.batchId).where(sql`batch_id is not null`),
  index('expenses_category').on(t.categoryId).where(sql`category_id is not null`),
  uniqueIndex('expenses_import_once').on(t.groupId, t.importKey).where(sql`import_key is not null and deleted_at is null`),
]);
export const expensePayers = pgTable('expense_payers', {
  expenseId: uuid('expense_id').notNull().references(() => expenses.id, { onDelete: 'cascade' }),
  memberId: uuid('member_id').notNull().references(() => members.id),
  amountMinor: minor('amount_minor').notNull(),
  countedMinor: minor('counted_minor').notNull(),
}, (t) => [primaryKey({ columns: [t.expenseId, t.memberId] }), index('expense_payers_member').on(t.memberId, t.expenseId)]);
export const expenseShares = pgTable('expense_shares', {
  expenseId: uuid('expense_id').notNull().references(() => expenses.id, { onDelete: 'cascade' }),
  memberId: uuid('member_id').notNull().references(() => members.id),
  inputValue: minor('input_value'),
  amountMinor: minor('amount_minor').notNull(),
  countedMinor: minor('counted_minor').notNull(),
  locked: boolean('locked').notNull().default(false),
}, (t) => [primaryKey({ columns: [t.expenseId, t.memberId] }), index('expense_shares_member').on(t.memberId, t.expenseId)]);
export const expenseItems = pgTable('expense_items', {
  id: uuid('id').primaryKey(),
  expenseId: uuid('expense_id').notNull().references(() => expenses.id, { onDelete: 'cascade' }),
  position: integer('position').notNull(),
  name: text('name').notNull(),
  kind: text('kind', { enum: ITEM }).notNull(),
  amountMinor: minor('amount_minor').notNull(),
}, (t) => [index('expense_items_expense').on(t.expenseId)]);
export const expenseItemMembers = pgTable('expense_item_members', {
  itemId: uuid('item_id').notNull().references(() => expenseItems.id, { onDelete: 'cascade' }),
  memberId: uuid('member_id').notNull().references(() => members.id),
  weight: minor('weight').notNull(),
}, (t) => [primaryKey({ columns: [t.itemId, t.memberId] }), index('expense_item_members_member').on(t.memberId)]);

export const comments = pgTable('comments', {
  id: uuid('id').primaryKey(),
  expenseId: uuid('expense_id').notNull().references(() => expenses.id),
  userId: uuid('user_id'),
  authorName: text('author_name').notNull(),
  body: text('body').notNull(),
  createdAt: at('created_at').notNull().defaultNow(),
  deletedAt: at('deleted_at'),
}, (t) => [index('comments_expense').on(t.expenseId), index('comments_user').on(t.userId)]);
export const attachments = pgTable('attachments', {
  id: uuid('id').primaryKey(),
  groupId: uuid('group_id').notNull().references(() => groups.id),
  expenseId: uuid('expense_id'),
  uploadedBy: uuid('uploaded_by'),
  storageKey: text('storage_key').notNull(),
  mime: text('mime').notNull(),
  bytes: integer('bytes').notNull(),
  createdAt: at('created_at').notNull().defaultNow(),
  deletedAt: at('deleted_at'),
}, (t) => [index('attachments_expense').on(t.expenseId), index('attachments_group').on(t.groupId), index('attachments_loose').on(t.createdAt).where(sql`expense_id is null`)]);

// ---- History and messages --------------------------------------------------
export const activityLog = pgTable('activity_log', {
  id: uuid('id').primaryKey(),
  groupId: uuid('group_id').notNull().references(() => groups.id),
  actorUserId: uuid('actor_user_id'),
  actorName: text('actor_name').notNull(), // keeps history readable after an account is deleted
  action: text('action').notNull(),
  entityType: text('entity_type').notNull(),
  entityId: uuid('entity_id').notNull(),
  before: jsonb('before'),
  after: jsonb('after'),
  createdAt: at('created_at').notNull().defaultNow(),
}, (t) => [index('activity_group').on(t.groupId, t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst()), index('activity_entity').on(t.entityId, t.createdAt.desc().nullsFirst())]);
export const notifications = pgTable('notifications', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull(),
  title: text('title').notNull(),
  body: text('body').notNull(),
  groupId: uuid('group_id'),
  entityType: text('entity_type'),
  entityId: uuid('entity_id'),
  readAt: at('read_at'),
  /** When it was handed to the person's phones, or null while it waits. */
  pushedAt: at('pushed_at'),
  createdAt: at('created_at').notNull().defaultNow(),
}, (t) => [index('notifications_user').on(t.userId, t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst()), index('notifications_unread').on(t.userId).where(sql`read_at is null`), index('notifications_to_push').on(t.createdAt).where(sql`pushed_at is null`)]);

export const invites = pgTable('invites', {
  id: uuid('id').primaryKey(),
  groupId: uuid('group_id').notNull().references(() => groups.id),
  tokenHash: text('token_hash').notNull().unique(),
  role: text('role', { enum: ROLE }).notNull().default('write'),
  memberId: uuid('member_id'), // the person this link is for
  createdBy: uuid('created_by'),
  createdAt: at('created_at').notNull().defaultNow(),
  expiresAt: at('expires_at').notNull(),
  revokedAt: at('revoked_at'),
}, (t) => [index('invites_group').on(t.groupId), index('invites_member').on(t.memberId)]);
/** People who asked to join with a group's ID. The row goes when they are let in, and stays for a while when they are not. */
export const joinRequests = pgTable('join_requests', {
  id: uuid('id').primaryKey(),
  groupId: uuid('group_id').notNull().references(() => groups.id),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  createdAt: at('created_at').notNull().defaultNow(),
  declinedAt: at('declined_at'),
}, (t) => [uniqueIndex('join_requests_once').on(t.groupId, t.userId), index('join_requests_user').on(t.userId)]);
export const friends = pgTable('friends', {
  id: uuid('id').primaryKey(),
  ownerUserId: uuid('owner_user_id').notNull(),
  userId: uuid('user_id'),
  name: text('name').notNull(),
  email: text('email'),
  phone: text('phone'),
  upiId: text('upi_id'),
  directGroupId: uuid('direct_group_id').references(() => groups.id),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
  version: integer('version').notNull().default(1),
}, (t) => [index('friends_owner').on(t.ownerUserId), index('friends_direct').on(t.directGroupId).where(sql`direct_group_id is not null`), index('friends_user').on(t.userId)]);
export const groupNotes = pgTable('group_notes', {
  id: uuid('id').primaryKey(),
  groupId: uuid('group_id').notNull().references(() => groups.id),
  title: text('title').notNull(),
  body: text('body').notNull(),
  updatedByName: text('updated_by_name').notNull(),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
  version: integer('version').notNull().default(1),
  deletedAt: at('deleted_at'),
}, (t) => [index('group_notes_group').on(t.groupId)]);
// ---- Khata: one person's own accounts with a maid, a landlord, a gym and so on --------------
export const khatas = pgTable('khatas', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  kind: text('kind', { enum: ['maid', 'landlord', 'milk', 'shop', 'gym', 'office', 'other'] }).notNull(),
  phone: text('phone'),
  note: text('note'),
  currency: text('currency').notNull(),
  keepsBalance: boolean('keeps_balance').notNull(),
  monthlyMinor: minor('monthly_minor'),
  nextDueOn: date('next_due_on'),
  dueDay: integer('due_day'), // the 31st stays the 31st after a short month
  archivedAt: at('archived_at'),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
  version: integer('version').notNull().default(1),
  deletedAt: at('deleted_at'),
}, (t) => [index('khatas_user').on(t.userId), index('khatas_due').on(t.nextDueOn).where(sql`next_due_on is not null and archived_at is null and deleted_at is null`)]);
export const khataEntries = pgTable('khata_entries', {
  id: uuid('id').primaryKey(),
  khataId: uuid('khata_id').notNull().references(() => khatas.id, { onDelete: 'cascade' }),
  kind: text('kind', { enum: ['due', 'paid', 'received'] }).notNull(),
  amountMinor: minor('amount_minor').notNull(),
  occurredOn: date('occurred_on').notNull(),
  note: text('note'),
  counted: boolean('counted').notNull(),
  autoOn: date('auto_on'), // the monthly date it was added for, so a month is never added twice, even after it was deleted
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
  version: integer('version').notNull().default(1),
  deletedAt: at('deleted_at'),
}, (t) => [index('khata_entries_list').on(t.khataId, t.occurredOn), uniqueIndex('khata_entries_auto').on(t.khataId, t.autoOn).where(sql`auto_on is not null`)]);
export const categoryMemory = pgTable('category_memory', {
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  phrase: text('phrase').notNull(),
  categoryId: uuid('category_id').notNull(),
}, (t) => [primaryKey({ columns: [t.userId, t.phrase] })]);

// ---- Repeating expenses ----------------------------------------------------
export const recurringRules = pgTable('recurring_rules', {
  id: uuid('id').primaryKey(),
  groupId: uuid('group_id').notNull().references(() => groups.id),
  createdBy: uuid('created_by'),
  frequency: text('frequency', { enum: ['daily', 'weekly', 'monthly', 'yearly'] }).notNull(),
  interval: integer('interval').notNull().default(1),
  startOn: date('start_on').notNull(),
  untilOn: date('until_on'),
  maxCount: integer('max_count'),
  createdCount: integer('created_count').notNull().default(0),
  nextOn: date('next_on'), // null once the schedule has ended
  timezone: text('timezone').notNull(),
  template: jsonb('template').notNull(),
  active: boolean('active').notNull().default(true),
  pausedReason: text('paused_reason'),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
  version: integer('version').notNull().default(1),
  deletedAt: at('deleted_at'),
}, (t) => [index('recurring_group').on(t.groupId), index('recurring_due').on(t.nextOn).where(sql`active and deleted_at is null`)]);
/** One row for each date a rule has produced. The primary key makes a second copy impossible. */
export const recurringRuns = pgTable('recurring_runs', {
  ruleId: uuid('rule_id').notNull().references(() => recurringRules.id),
  occursOn: date('occurs_on').notNull(),
  expenseId: uuid('expense_id').notNull(),
  createdAt: at('created_at').notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.ruleId, t.occursOn] })]);

// ---- Splitting a bill live -------------------------------------------------
export const liveSplits = pgTable('live_splits', {
  id: uuid('id').primaryKey(),
  groupId: uuid('group_id').notNull().references(() => groups.id),
  createdBy: uuid('created_by').notNull(),
  title: text('title').notNull(),
  currency: text('currency').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  status: text('status', { enum: ['open', 'saved', 'closed'] }).notNull().default('open'),
  expiresAt: at('expires_at').notNull(),
  expenseId: uuid('expense_id'),
  createdAt: at('created_at').notNull().defaultNow(),
}, (t) => [index('live_splits_group').on(t.groupId, t.createdBy), index('live_splits_expiry').on(t.expiresAt)]);
export const liveSplitItems = pgTable('live_split_items', {
  id: uuid('id').primaryKey(),
  liveSplitId: uuid('live_split_id').notNull().references(() => liveSplits.id, { onDelete: 'cascade' }),
  position: integer('position').notNull(),
  name: text('name').notNull(),
  kind: text('kind', { enum: ITEM }).notNull(),
  amountMinor: minor('amount_minor').notNull(),
}, (t) => [index('live_split_items_bill').on(t.liveSplitId)]);
export const liveSplitGuests = pgTable('live_split_guests', {
  id: uuid('id').primaryKey(),
  liveSplitId: uuid('live_split_id').notNull().references(() => liveSplits.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  tokenHash: text('token_hash').notNull(),
  createdAt: at('created_at').notNull().defaultNow(),
}, (t) => [index('live_split_guests_bill').on(t.liveSplitId)]);
export const liveSplitClaims = pgTable('live_split_claims', {
  itemId: uuid('item_id').notNull().references(() => liveSplitItems.id, { onDelete: 'cascade' }),
  guestId: uuid('guest_id').notNull().references(() => liveSplitGuests.id, { onDelete: 'cascade' }),
}, (t) => [primaryKey({ columns: [t.itemId, t.guestId] }), index('live_split_claims_guest').on(t.guestId)]);

/** Units of `currency` for 1 US dollar, kept as text. */
export const exchangeRates = pgTable('exchange_rates', {
  currency: text('currency').notNull(),
  rateDate: date('rate_date').notNull(),
  perUsd: text('per_usd').notNull(),
  source: text('source').notNull(),
}, (t) => [primaryKey({ columns: [t.currency, t.rateDate] }), index('exchange_rates_date').on(t.rateDate)]);
