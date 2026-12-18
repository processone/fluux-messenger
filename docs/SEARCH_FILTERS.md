# Message search filters

Open Search and type words, or open **Filters** to narrow the messages without learning search syntax. The filter dialog offers From (including Me), Date (presets or an inclusive custom day range), and Contains (Images, Links, Files and Polls). A custom range may leave either end open. Open From and type to narrow the available senders by name, room label or direct-chat address, ignoring case and accents. Anyone and Me stay above the scrollable matches. Arrow keys highlight a sender; Enter or a click chooses that sender in the draft without applying it. Tab moves on without choosing. Choices stay in the dialog until Apply. When the sender picker is open, the first Escape closes only the picker and returns focus to its closed control. Escape from the closed picker discards unapplied choices and returns to the search field. Clear filters clears the dialog's choices; Apply commits that change.

Applied choices appear as removable chips, not text inserted into the search field. All / Chats / Rooms independently selects the kind of conversation. A selected person in a room is tied to that room's stable occupant identity when available; an old row without an occupant identity may match the selected nickname, but a conflicting known occupant never does.

Typed conditions that a dialog section cannot represent remain unchanged until that section is edited. Picked conditions are parsed separately from typed text, so an unfinished phrase cannot swallow them.

Typed operators remain available:

- `from:alice`, `from:"Bob Smith"`, `from:me` and `is:mine` select a sender.
- `has:image`, `has:link`, `has:file` and `has:poll` select content. Files includes images. An attachment's own URL is not a separate link.
- `after:2024-03-01` excludes that day; `before:2024-04-01` excludes that day. `on:2024-03`, `during:2024` and `on:2024-03-01..2024-03-15` include the named month, year or range.
- Numeric dates use the interface language's order; ISO dates are unambiguous. Days run from local midnight to the next local midnight, including daylight-saving transitions.
- Operators inside quoted phrases stay literal. Removing a chip removes its exact operator, not a lookalike elsewhere in the text.

Suggestions appear after an explicit prefix such as `from:` or `has:`, not while typing ordinary words. Arrow keys highlight suggestions; Enter accepts one. Tab keeps normal focus navigation. Escape dismisses suggestions without clearing the query. Incomplete, invalid and inverted date filters must be corrected before searching. Dates alone still need a word or a sender/content condition.

## Local history preparation

The existing time-sorted word-posting store also holds sender and content facets. No extra index table or message-cache schema is required. Searches start with the rarest in-range posting group and intersect the remaining groups; small conversations retain their existing direct path. Prefix searches discover distinct words by scanning posting keys. This lexicon discovery can inspect keys outside the date window. The message-posting pages themselves remain range bounded. Searching does not scan the message cache for content filters.

Search storage version 7 removes the old word lists. Until the background copy finishes, version 6 keeps search and cleanup available. The copy reads stored search documents, including results known only from server search. After the copy completes, older tabs must reload when version 7 takes over. Search cleanup records the account or conversation in a separate IndexedDB transaction so it can survive a blocked upgrade and a reload. Logout retires the session's local writers and confirms the account's message-cache wipe before the desktop can reload or show sign-in, even on a terminal connection error. Fluux saves the search purge for replay or attempts it directly if the save fails. If neither operation commits after the message cache was cleared, logout fails and archive history no longer assumes the cleared rows are available locally.

Fluux prepares facets in batches of at most 100 documents. A separate facet-build marker also repairs prerelease version-6 rows. Documents, facet postings and the checkpoint commit in the same transaction. Another tab cannot move the checkpoint backwards. An account change cancels the current preparation.

Word and date search remain available while facets are preparing. Sender/content searches wait and rerun when preparation completes. Missing historical attachment/poll metadata is unknown, not proof that content is absent: these rows do not receive guessed content facets, and affected searches warn that older matches may be missing. Authoritative replay can repair them. Failed preparation reports the failure and offers Retry rather than spinning indefinitely.

## Server archive

Search server archive is explicit. A capable server receives words and date bounds; Fluux applies the same sender/content conditions to returned canonical messages. A scoped one-to-one search can instead page the archive without full-text support, including filter-only queries. Each request reads up to 100 archive entries, keeps the same bounds and moves toward older entries. Each press may read up to 20 pages (2,000 archive entries), stopping earlier at 100 matches or archive completion. The public paging helper paces successive requests and resumes partially consumed pages at the last consumed archive ID. Load more remains available after an empty filtered page when its cursor advanced. Completion, cancellation, missing cursors and stalled cursors stop paging. Detached archive searches do not claim timeline coverage or change gaps.

Local history is not the complete server archive. Filter-only server searches remain limited to supported one-to-one paging; room archive search requires words and server full-text support.

## Verification helpers

`e2e/search-filters.ts` owns the responsive keyboard/dialog journey in the normal browser gate. Run its Chromium and WebKit projects with `--project=search-filters-chromium --project=search-filters-webkit` using `e2e/playwright.e2e.config.ts`.

The empty-result announcement also needs an actual screen reader; observing status text in a browser test is not spoken-output proof. With isolated demo data:

1. Enable the screen reader, open Search, type `design`, then open Filters and From.
2. Type `nobody-matches-this-name`. Observe the localized empty-result message being spoken while input focus stays in From; do not select a row or move focus to the message.
3. Press Escape once. Confirm the closed sender choice is unchanged and the message search still contains `design`.

Keep the tested version, OS, screen reader, locale, spoken output and focus/selection observations with the run. Restore the previous screen-reader state afterward.

The on-demand measurement belongs to the SDK benchmark set: run `npm run bench:search:browser -w @fluux/sdk`. Its driver starts and stops its own loopback page, runs Chromium and WebKit in disposable contexts, and writes `packages/fluux-sdk/bench/results/searchIndex.browser.json`. Set `BENCH_SEARCH_OUTPUT` to keep a chosen output file elsewhere. `-- --check` checks both browser loaders and the corpus without seeding history or taking measurements.

The benchmark uses the same 50,000-message repetition of the shipped conversation corpus for both variants. The historical variant loads the actual version-5 index source from an available Git reference over the same shipped cache and identity primitives; the candidate uses the current index. `BENCH_SEARCH_BASE` selects that historical reference, defaulting to the version-5 baseline recorded in the driver. The output identifies both versions, the historical source digest and the shared-primitives version. No copied helpers, second checkout or running app server is needed. See the [benchmark method](../packages/fluux-sdk/bench/README.md#search-index-cost).

The measurement records word-only median/p95 for both implementations, candidate migration duration and facet row count, and document/posting reads for narrow and broad date windows. The candidate's separate pre-facet reading is not called an old-code baseline. Investigate repeatable word-only slowdown before accepting the cost.

The helpers in `packages/fluux-sdk/src/utils/fixtures/searchHistory.ts` also generate disposable archive history for service qualification. The historical seeder writes the explicit version-5 schema, not a stripped candidate database. These browser fixtures do not establish server behavior: qualify actual archive paging separately against a disposable XMPP service, with server full-text enabled and disabled, including an empty filtered first page and unchanged timeline coverage.

The panel, notices and preparation messages are localized in all 34 supported languages.
