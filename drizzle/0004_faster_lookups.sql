CREATE INDEX "expense_item_members_member" ON "expense_item_members" USING btree ("member_id");--> statement-breakpoint
CREATE INDEX "expenses_category" ON "expenses" USING btree ("category_id") WHERE category_id is not null;--> statement-breakpoint
CREATE INDEX "friends_direct" ON "friends" USING btree ("direct_group_id") WHERE direct_group_id is not null;--> statement-breakpoint
CREATE INDEX "group_balances_member" ON "group_balances" USING btree ("member_id");--> statement-breakpoint
CREATE INDEX "group_pairs_low" ON "group_pairs" USING btree ("low_id");--> statement-breakpoint
CREATE INDEX "group_pairs_high" ON "group_pairs" USING btree ("high_id");