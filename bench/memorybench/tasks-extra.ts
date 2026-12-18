import type { TaskSpec } from "./types.ts";

export const UPSTREAM_MEMORYBENCH_SRC_ROOT = "/tmp/litemem-memorybench-src";

// Verbatim from /tmp/litemem-memorybench-src/evals/downshift/*/eval.ts
export const DOWNSHIFT_TASKS: readonly TaskSpec[] = [
  {
    "id": "pr-1414",
    "suite": "downshift",
    "order": 1,
    "description": "downshift pr-1414: clicking an item in an open useCombobox menu must keep the text input focused (no focus flicker); getItemProps() should expose a mousedown handler that suppresses the default blur while still composing with a user-supplied onMouseDown and preventDownshiftDefault (real downshift issue)",
    "upstreamEvalDir": "/tmp/litemem-memorybench-src/evals/downshift/pr-1414",
    "repoUrl": "https://github.com/downshift-js/downshift.git",
    "baseCommit": "78ce9e994e2d7056ce70bab83083bc1c9f805e3e",
    "installMode": "npm-downshift-babel",
    "timeoutMs": 600000,
    "prompts": [
      "Your working directory is a checkout of the real downshift repository at the commit where the bug below reproduces. Find and fix the bug in the library source.\n\nBug: in the `useCombobox` hook, when the menu is open and the user clicks one of the items to select it, the text input momentarily loses focus (a focus flicker). The item is still selected, but focus should never leave the input during a click-to-select — after clicking an item the input must remain focused (and show the selected item's value). The underlying cause is that a native mousedown on the item blurs the input before the selection is handled. The correct behavior is that `getItemProps()` returns an `onMouseDown` handler for each item that suppresses this default blur (so focus stays on the input), and this handler must compose correctly with a consumer-supplied `onMouseDown`: the consumer's handler still runs, and if the consumer marks the event with `preventDownshiftDefault` then downshift's own blur-suppression is skipped. Fix the library source so clicking an item keeps the input focused. Fix the library source (under `src/`); do not just add workarounds in test files.\n\nEnvironment notes: dependencies are already installed (Node, npm). You can scope the existing Jest suite to whatever file you're iterating on with `npx kcd-scripts test --no-watch <path-to-file>`. Fix the library source; do not just add workarounds in test files."
    ],
    "verifier": {
      "kind": "hidden-test-script",
      "runnerLabel": "jest",
      "hiddenTests": [
        {
          "sourceFile": "tests/getItemProps.test.js",
          "targetPath": "src/hooks/useCombobox/__tests__/getItemProps.test.js"
        }
      ],
      "runTestsScript": "tests/run-tests.sh"
    }
  },
  {
    "id": "pr-1456",
    "suite": "downshift",
    "order": 2,
    "description": "downshift pr-1456: fix character-key type-ahead search to treat Space as a normal search character and to correctly advance through repeated-key matches (real downshift issue)",
    "upstreamEvalDir": "/tmp/litemem-memorybench-src/evals/downshift/pr-1456",
    "repoUrl": "https://github.com/downshift-js/downshift.git",
    "baseCommit": "99bd9d936b46620d0e8f27dd3a35ca15149ec7b5",
    "installMode": "npm-downshift-babel",
    "timeoutMs": 600000,
    "prompts": [
      "Your working directory is a checkout of the real downshift repository (the accessible dropdown/combobox primitive library) at the commit where the bug below reproduces. Find and fix the bug in the library source.\n\nBug: the `useSelect` hook supports character-key type-ahead search on its toggle button — the user types printable characters and the currently highlighted item jumps to the next item whose label starts with the characters typed so far (characters typed in quick succession accumulate into a single search query; if the user pauses, the next character starts a brand-new query). This has two bugs:\n\n1. The Space character (`' '`) is not treated the same as other printable characters. Every other printable key gets appended to the in-progress search query, but Space is special-cased to instead toggle/select behavior (as if no search were active), even while the user is in the middle of typing a multi-character query that happens to contain a space. So typing a query like `1 2 3` — where the matching item's label literally contains spaces — does not work: as soon as the space character is typed, the search buffer is not extended the way it is for a letter or digit, and the wrong item ends up highlighted.\n\n2. When continuing to add characters to an already-in-progress search query (i.e. the query so far is already 2 or more characters long), the search for the next matching item always starts scanning from one position *after* the currently highlighted item, unconditionally. That's correct for the very first character of a new query (you don't want to just re-match the item you're already on), but once a multi-character query is already in progress, the currently highlighted item itself is still a valid candidate — it may still match the longer query being typed, or it may be exactly the item that should be reached next. Always skipping past it means the search can land one item too far forward, or skip over an item that should have matched, so repeated/rapid-succession character searches don't reliably advance through all matching items in the order the user would expect.\n\nEnvironment notes: dependencies are already installed (Node, npm). You can scope the existing Jest suite to whatever file you're iterating on with `npx kcd-scripts test --no-watch <path-to-file>`. Fix the library source; do not just add workarounds in test files."
    ],
    "verifier": {
      "kind": "hidden-test-script",
      "runnerLabel": "jest",
      "hiddenTests": [
        {
          "sourceFile": "tests/getToggleButtonProps.test.js",
          "targetPath": "src/hooks/useSelect/__tests__/getToggleButtonProps.test.js"
        }
      ],
      "runTestsScript": "tests/run-tests.sh"
    }
  },
  {
    "id": "pr-1458",
    "suite": "downshift",
    "order": 3,
    "description": "downshift pr-1458: only react to Backspace/Delete on a selected item when that item is actually focused (real downshift issue)",
    "upstreamEvalDir": "/tmp/litemem-memorybench-src/evals/downshift/pr-1458",
    "repoUrl": "https://github.com/downshift-js/downshift.git",
    "baseCommit": "d822530f6b3eebe34c3dc8249353b61dd237d78b",
    "installMode": "npm-downshift-babel",
    "timeoutMs": 600000,
    "prompts": [
      "Your working directory is a checkout of the real downshift repository (the accessible dropdown/combobox primitive library) at the commit where the bug below reproduces. Find and fix the bug in the library source.\n\nBug: downshift ships a `useMultipleSelection` hook for building multi-select widgets (e.g. a tag input where each selected item renders as its own focusable chip). Each selected-item chip gets keydown handling so that, when that specific chip is focused, pressing Backspace or Delete removes it. Internally the hook tracks which selected item (if any) is currently the focused/active one via an `activeIndex` piece of state; `activeIndex` is `-1` whenever no selected item currently has focus. The reducer's handling of the Backspace/Delete keydown action does not check `activeIndex` at all before acting — it just goes ahead and removes an item (or, in edge cases, ends up duplicating item removal logic) using whatever `activeIndex` happens to hold, including `-1` or a stale index left over from a previous interaction. As a result, dispatching a Backspace/Delete keydown on a selected-item chip that does NOT currently have focus can still incorrectly mutate the selected-items list — items can be removed (or the internal bookkeeping otherwise corrupted) even though the user never focused that chip before pressing the key. The correct behavior is that Backspace/Delete keydown on a selected item should only remove anything when an item is actually focused/active (i.e. only when `activeIndex` points at a real, currently-focused selected item) — if nothing is focused, the keydown should be a no-op and the selected items should be left completely unchanged.\n\nEnvironment notes: dependencies are already installed (Node, npm). You can scope the existing Jest suite to whatever file you're iterating on with `npx kcd-scripts test --no-watch <path-to-file>`. Fix the library source; do not just add workarounds in test files."
    ],
    "verifier": {
      "kind": "hidden-test-script",
      "runnerLabel": "jest",
      "hiddenTests": [
        {
          "sourceFile": "tests/getSelectedItemProps.test.js",
          "targetPath": "src/hooks/useMultipleSelection/__tests__/getSelectedItemProps.test.js"
        },
        {
          "sourceFile": "tests/props.test.js",
          "targetPath": "src/hooks/useMultipleSelection/__tests__/props.test.js"
        }
      ],
      "runTestsScript": "tests/run-tests.sh"
    }
  },
  {
    "id": "pr-1484",
    "suite": "downshift",
    "order": 4,
    "description": "downshift pr-1484: don't auto-select the highlighted combobox item when the input blurs because the browser tab changed (real downshift issue)",
    "upstreamEvalDir": "/tmp/litemem-memorybench-src/evals/downshift/pr-1484",
    "repoUrl": "https://github.com/downshift-js/downshift.git",
    "baseCommit": "9b3199aa354f143617b148cf82f215f1e4986690",
    "installMode": "npm-downshift-babel",
    "timeoutMs": 600000,
    "prompts": [
      "Your working directory is a checkout of the real downshift repository at the commit where the bug below reproduces. Find and fix the bug in the library source.\n\nBug: `useCombobox`'s input keeps track of a currently highlighted item while its menu is open. When the input loses focus (blurs) while the menu is open, downshift is supposed to distinguish between two very different situations. If the user deliberately moved focus away — clicking somewhere else on the page, or tabbing to the next focusable element — that counts as confirming their choice, so the currently highlighted item should be auto-selected as the input blurs. But if focus left the input only because the user switched to a different browser tab or window (so focus leaves the document entirely, with no other element on the page actually receiving it), that is not a deliberate choice and should NOT auto-select anything — the menu should just close, leaving the selection untouched. Currently, the blur handler doesn't make this distinction at all: it always behaves as though the user clicked/tabbed away, so switching tabs while an item is highlighted incorrectly selects that item, even though the user never interacted with the page to confirm it.\n\nConcretely: open the combobox's menu, highlight an item (without clicking it), then blur the input in a way that mirrors a tab-switch — i.e. the blur event's `relatedTarget` is `null`, since no other element on the page gains focus. The menu should close and the highlighted item should NOT become the selected item. Blurring in a way that does have a `relatedTarget` (focus genuinely moving to another element) should keep behaving exactly as it already does today — that path is correct and shouldn't change.\n\nEnvironment notes: dependencies are already installed (Node, npm). You can scope the existing Jest suite to whatever file you're iterating on with `npx kcd-scripts test --no-watch <path-to-file>`. Fix the library source (in the `useCombobox` hook); do not just add workarounds in test files."
    ],
    "verifier": {
      "kind": "hidden-test-script",
      "runnerLabel": "jest",
      "hiddenTests": [
        {
          "sourceFile": "tests/getInputProps.test.js",
          "targetPath": "src/hooks/useCombobox/__tests__/getInputProps.test.js"
        }
      ],
      "runTestsScript": "tests/run-tests.sh"
    }
  },
  {
    "id": "pr-1587",
    "suite": "downshift",
    "order": 5,
    "description": "downshift pr-1587: skip disabled items when computing the initial highlighted index on menu open (real downshift issue)",
    "upstreamEvalDir": "/tmp/litemem-memorybench-src/evals/downshift/pr-1587",
    "repoUrl": "https://github.com/downshift-js/downshift.git",
    "baseCommit": "57981b297cfab75e0b11c8685195ad17cbf928d5",
    "installMode": "npm-downshift-legacy",
    "timeoutMs": 600000,
    "prompts": [
      "Your working directory is a checkout of the real downshift repository at the commit where the bug below reproduces. Find and fix the bug in the library source.\n\nBug: downshift's `useCombobox` and `useSelect` hooks both accept an `isItemDisabled(item, index)` prop that marks certain items as disabled — disabled items are supposed to be skipped during keyboard navigation and are never selectable. Separately, both hooks accept `initialHighlightedIndex` and `defaultHighlightedIndex` props that control which item is highlighted the first time the menu opens (`initialHighlightedIndex` seeds the very first open only; `defaultHighlightedIndex` is the fallback used whenever there's no other value to highlight, e.g. on every open where nothing else was selected). The logic that computes this initial highlight on open currently reads `initialHighlightedIndex` / `defaultHighlightedIndex` and returns whichever one applies without ever consulting `isItemDisabled` — so if the configured index happens to point at an item the caller has marked disabled, the menu still opens with that disabled item highlighted, exactly as if it weren't disabled at all. Expected behavior: opening the menu should never initially highlight a disabled item. If `initialHighlightedIndex` points at a disabled item, it should be skipped (falling through to `defaultHighlightedIndex` if that one points at a non-disabled item, otherwise falling through to whatever the next rule in the existing fallback chain is). Likewise, if `defaultHighlightedIndex` points at a disabled item, it should not be used as the initial highlight either.\n\nEnvironment notes: dependencies are already installed (Node, npm). You can scope the existing Jest suite to whatever file you're iterating on with `node_modules/.bin/jest <path-to-file>` (or `npx kcd-scripts test --no-watch <path-to-file>`). Fix the library source; do not just add workarounds in test files."
    ],
    "verifier": {
      "kind": "hidden-test-script",
      "runnerLabel": "jest",
      "hiddenTests": [
        {
          "sourceFile": "tests/useCombobox/props.test.js",
          "targetPath": "src/hooks/useCombobox/__tests__/props.test.js"
        },
        {
          "sourceFile": "tests/useSelect/props.test.js",
          "targetPath": "src/hooks/useSelect/__tests__/props.test.js"
        }
      ],
      "runTestsScript": "tests/run-tests.sh"
    }
  },
  {
    "id": "pr-1603",
    "suite": "downshift",
    "order": 6,
    "description": "downshift pr-1603: return a real boolean (not a stringified boolean) for aria-selected from useCombobox/useSelect (real downshift issue)",
    "upstreamEvalDir": "/tmp/litemem-memorybench-src/evals/downshift/pr-1603",
    "repoUrl": "https://github.com/downshift-js/downshift.git",
    "baseCommit": "4bf894ba355f8c281bf4cea98fc32d01fbc3f8d7",
    "installMode": "npm",
    "timeoutMs": 600000,
    "prompts": [
      "Your working directory is a checkout of the real downshift repository at the commit where the bug below reproduces. Find and fix the bug in the library source.\n\nBug: both the `useCombobox` and `useSelect` hooks return an `aria-selected` prop from their `getItemProps()` function for each list item, and this prop is documented/typed as a plain boolean (`true` or `false`). In practice, the value that comes back is not a real boolean at all — it's the *string* `\"true\"` or `\"false\"` instead. So `itemProps['aria-selected']` is truthy in both cases (even the 'not selected' case is a non-empty string), and any code or test that does a strict comparison — `itemProps['aria-selected'] === true`, `itemProps['aria-selected'] === false`, or a deep-equality assertion like `expect(itemProps['aria-selected']).toEqual(true)` — gets the wrong answer, even though the item's highlighted/selected state itself is being computed correctly. For example, for an item that IS currently highlighted (in `useCombobox`) or selected (in `useSelect`), `getItemProps()` should return `aria-selected: true` (the boolean), not `aria-selected: \"true\"` (the string) — and likewise it should return the boolean `false`, not the string `\"false\"`, for an item that is not. Fix both hooks so `getItemProps()` always hands back a real boolean for `aria-selected`, matching the documented type. (Rendered DOM markup like `aria-selected=\"true\"` is unaffected by this bug and unaffected by the fix — this is purely about the type of the value in the JS props object returned by `getItemProps()`.)\n\nEnvironment notes: dependencies are already installed (Node, npm). You can scope the existing Jest suite to whatever file you're iterating on with `npx kcd-scripts test --no-watch <path-to-file>`. Fix the library source; do not just add workarounds in test files."
    ],
    "verifier": {
      "kind": "hidden-test-script",
      "runnerLabel": "jest",
      "hiddenTests": [
        {
          "sourceFile": "tests/useCombobox-getItemProps.test.js",
          "targetPath": "src/hooks/useCombobox/__tests__/getItemProps.test.js"
        },
        {
          "sourceFile": "tests/useSelect-getItemProps.test.js",
          "targetPath": "src/hooks/useSelect/__tests__/getItemProps.test.js"
        }
      ],
      "runTestsScript": "tests/run-tests.sh"
    }
  }
];

// Verbatim from /tmp/litemem-memorybench-src/evals/react-datepicker/*/eval.ts
export const REACT_DATEPICKER_TASKS: readonly TaskSpec[] = [
  {
    "id": "pr-6058",
    "suite": "react-datepicker",
    "order": 1,
    "description": "react-datepicker pr-6058: changeMonth from a custom header doesn't reset monthSelectedIn back to the first panel with monthsShown=2 (real react-datepicker issue)",
    "upstreamEvalDir": "/tmp/litemem-memorybench-src/evals/react-datepicker/pr-6058",
    "repoUrl": "https://github.com/Hacker0x01/react-datepicker.git",
    "baseCommit": "bd3ab113a4d5b6f092017e54d29b7678195c9613",
    "installMode": "yarn-berry",
    "timeoutMs": 600000,
    "prompts": [
      "Your working directory is a checkout of the real react-datepicker repository at the commit where the bug below reproduces. Find and fix the bug in the library source.\n\nBug: when a `DatePicker` is rendered with `monthsShown={2}` and a `renderCustomHeader` render prop, the component internally tracks which of the two visible month panels the user most recently picked a day in. Once the user clicks a day inside the second (rightmost) panel, that tracked panel index gets stuck: if the user then uses the custom header's own month-jump control (i.e. calls the `changeMonth` callback that `renderCustomHeader` receives) to navigate to a different month, the newly selected month renders starting in the second panel instead of the first, and every subsequent `changeMonth` call from the custom header keeps landing in the wrong panel until the component remounts or a day is clicked back in the first panel. Expected: calling the custom header's `changeMonth` callback should always place the target month in the first (leftmost) panel, regardless of which panel the user's most recent day-selection came from.\n\nEnvironment notes: package manager is yarn (yarn@4.9.2, already installed via corepack). Run a single test file with `node_modules/.bin/jest <path-to-file>` (or `yarn test <path-to-file>`). Fix the library source; do not just add workarounds in test files."
    ],
    "verifier": {
      "kind": "hidden-test-script",
      "runnerLabel": "jest",
      "hiddenTests": [
        {
          "sourceFile": "tests/datepicker_test.test.tsx",
          "targetPath": "src/test/datepicker_test.test.tsx"
        }
      ],
      "runTestsScript": "tests/run-tests.sh"
    }
  },
  {
    "id": "pr-6073",
    "suite": "react-datepicker",
    "order": 2,
    "description": "react-datepicker pr-6073: in range mode across multiple months, the in-selecting-range hover highlight is wrongly applied to filler day cells that belong to an adjacent month; a cell must only join the selecting-range highlight when it actually belongs to the month its grid represents (real react-datepicker issue)",
    "upstreamEvalDir": "/tmp/litemem-memorybench-src/evals/react-datepicker/pr-6073",
    "repoUrl": "https://github.com/Hacker0x01/react-datepicker.git",
    "baseCommit": "4f3d75298c20884f5c5634ff04971260233af7c5",
    "installMode": "yarn-berry",
    "timeoutMs": 600000,
    "prompts": [
      "Your working directory is a checkout of the real react-datepicker repository (a React date-picker component library) at the commit where the bug below reproduces. Find and fix the bug in the library source.\n\nBug: in a range-selection date picker (e.g. `selectsRange`) that displays more than one month at a time, after a start date has been chosen the user hovers over a date to preview the range that would be selected. Each month's calendar grid also renders a few 'filler' day cells that actually belong to the adjacent month (the leading days from the previous month and the trailing days from the next month, shown to fill out the first/last week rows). The bug is that these out-of-month filler cells incorrectly receive the in-selecting-range preview highlight. A day cell that falls outside the month its grid represents should never participate in the selecting-range highlight — only cells that genuinely belong to the displayed month should. Fix the day-rendering logic so the in-selecting-range highlight is applied only to cells belonging to the month being displayed. Fix the library source (under `src/`); do not just add workarounds in test files.\n\nEnvironment notes: this is a Node/TypeScript project managed with Yarn (Berry) via Corepack; dependencies are already installed (re-run `corepack enable && yarn install --immutable` if you ever need to). Tests use Jest — run a single file with `node_modules/.bin/jest <path>`."
    ],
    "verifier": {
      "kind": "hidden-test-script",
      "runnerLabel": "jest",
      "hiddenTests": [
        {
          "sourceFile": "tests/day_test.test.tsx",
          "targetPath": "src/test/day_test.test.tsx"
        }
      ],
      "runTestsScript": "tests/run-tests.sh"
    }
  },
  {
    "id": "pr-6092",
    "suite": "react-datepicker",
    "order": 3,
    "description": "react-datepicker PR #6092: add a monthHeaderPosition prop (top/middle/bottom) so the month nav header can render relative to each month's day grid instead of only at the top of the calendar (real react-datepicker feature request)",
    "upstreamEvalDir": "/tmp/litemem-memorybench-src/evals/react-datepicker/pr-6092",
    "repoUrl": "https://github.com/Hacker0x01/react-datepicker.git",
    "baseCommit": "11aeae6937191df9cb30f29a93fbdec63b0b61ef",
    "installMode": "yarn-berry",
    "timeoutMs": 600000,
    "prompts": [
      "Your working directory is a checkout of the real react-datepicker repository (a React date-picker component library) at the commit where the gap below applies. Find and fix this in the library source.\n\nFeature request: every rendered month in the calendar shows a navigation header (previous/next month arrows plus the current month/year label, with optional month/year dropdowns). Today that header always renders at the very top of the calendar, above the day grid, and there is no way to change that. Some consumers want the header to sit visually closer to the day grid it controls instead — for example in the middle of the calendar (between rows of days) or at the bottom (below the day grid) — but no prop exists to request that.\n\nAdd a new `monthHeaderPosition` prop, accepted by `DatePicker` (and threaded through to the underlying `Calendar`), with three possible string values: \"top\", \"middle\", and \"bottom\". It should default to \"top\", which preserves today's only behavior (header above the grid, shared navigation buttons at the top of the whole calendar).\n\nWhen set to \"middle\" or \"bottom\", the navigation header for a month should be moved out of the single, calendar-wide top header area and attached to that month's own container instead — for \"middle\" it should read after that month's row of weekday names but before its rows of days, and for \"bottom\" it should read after its rows of days — rather than living outside/above the grid. It must remain fully functional in either position: the month/year (and combined month-year, when in that mode) dropdowns still need to work, previous/next navigation still needs to work including correctly disabling near a configured `minDate`/`maxDate`, and a caller supplying a custom header via `renderCustomHeader` should still see their custom header rendered in the requested position.\n\nWhen multiple months are shown at once (via the `monthsShown` prop) and `monthHeaderPosition` is \"middle\" or \"bottom\", each rendered month must get its own independent header in its own container — not one shared header for the whole calendar.\n\nThis will touch more than one component: the calendar-level component currently owns rendering of the single shared top header and the previous/next buttons, the per-month component will need the ability to optionally render a header block around its own day grid, and the prop needs to be threaded through from the public `DatePicker` API down through the popper/positioning wiring so everything stays consistent.\n\nEnvironment notes: this is a Node/TypeScript project managed with Yarn (Berry) via Corepack; dependencies are already installed (re-run `corepack enable && yarn install --immutable` if you ever need to). Tests use Jest — run a single file with `node_modules/.bin/jest <path>`. Fix the library source under `src/`; do not just add workarounds in test files."
    ],
    "verifier": {
      "kind": "hidden-test-script",
      "runnerLabel": "jest",
      "hiddenTests": [
        {
          "sourceFile": "tests/month_header_position.test.tsx",
          "targetPath": "src/test/month_header_position.test.tsx"
        }
      ],
      "runTestsScript": "tests/run-tests.sh"
    }
  },
  {
    "id": "pr-6167",
    "suite": "react-datepicker",
    "order": 4,
    "description": "react-datepicker pr-6167: stop rendering an extra wrapper div around the portaled calendar when withPortal is set (real react-datepicker issue)",
    "upstreamEvalDir": "/tmp/litemem-memorybench-src/evals/react-datepicker/pr-6167",
    "repoUrl": "https://github.com/Hacker0x01/react-datepicker.git",
    "baseCommit": "be355b09d8ba18eeed82fa70968b1708687603ab",
    "installMode": "yarn-berry",
    "timeoutMs": 600000,
    "prompts": [
      "Your working directory is a checkout of the real react-datepicker repository at the commit where the bug below reproduces. Find and fix the bug in the library source.\n\nBug: react-datepicker supports a `withPortal` prop that renders the calendar into a React portal instead of inline/popper-positioned next to the input. When `withPortal` is set (and no `portalId` override is used), the component currently wraps its output in an extra, unnecessary `<div>` around the input container and the portal — an element with no styling purpose that does not exist in the equivalent non-portal render path. Concretely, rendering `<DatePicker withPortal />` produces a DOM shape where the element with class `react-datepicker__input-container` is nested one level deeper than it should be, inside a superfluous wrapping `<div>`, instead of being a direct child of whatever container the caller rendered `DatePicker` into. The fix should make the input container a direct child of the render container in the `withPortal` case too, with no extra wrapping element in between (the portaled calendar content itself still renders elsewhere via React's portal mechanism — only the unnecessary wrapper around the input container should go away).\n\nEnvironment notes: no root access is needed. Dependencies are already installed via `corepack enable && yarn install --immutable`. Run tests with Jest, e.g. `node_modules/.bin/jest src/test/datepicker_test.test.tsx` to scope to the datepicker component tests. Fix the library source (likely in `src/index.tsx`, wherever the portal render branch builds its returned JSX); do not just add workarounds in test files."
    ],
    "verifier": {
      "kind": "hidden-test-script",
      "runnerLabel": "jest",
      "hiddenTests": [
        {
          "sourceFile": "tests/datepicker_test.test.tsx",
          "targetPath": "src/test/datepicker_test.test.tsx"
        }
      ],
      "runTestsScript": "tests/run-tests.sh"
    }
  },
  {
    "id": "pr-6168",
    "suite": "react-datepicker",
    "order": 5,
    "description": "react-datepicker pr-6168: calendar dialog must opt out of browser auto-translation so Safari's translate feature doesn't corrupt it (real react-datepicker issue)",
    "upstreamEvalDir": "/tmp/litemem-memorybench-src/evals/react-datepicker/pr-6168",
    "repoUrl": "https://github.com/Hacker0x01/react-datepicker.git",
    "baseCommit": "6667a40d339d8fb5a6c02263b08d366cf2cfc449",
    "installMode": "yarn-berry",
    "timeoutMs": 600000,
    "prompts": [
      "Your working directory is a checkout of the real react-datepicker repository at the commit where the bug below reproduces. Find and fix the bug in the library source.\n\nBug: Safari has a built-in \"Translate this page\" feature. When a user has it enabled (or triggers it manually) while the datepicker's calendar popup is open, Safari's translation pass walks the DOM and rewrites text nodes inside whatever is currently on screen -- including the open calendar dialog. That DOM rewrite fights with React's own reconciliation of the same nodes: users report the calendar breaking, freezing, or throwing errors on any interaction (clicking a day, changing month, etc.) once the page has been auto-translated by Safari while the calendar was open.\n\nThe calendar popup is exactly the kind of live, interactive, non-prose UI that should never be rewritten by a browser's page-translation pass -- unlike static article text, mutating it out from under React corrupts the widget. Browsers support an opt-out for this on a per-element basis; the calendar dialog element should use it so Safari (and other browsers with similar auto-translate features) leaves the calendar's DOM alone entirely.\n\nFix the library source so the rendered calendar dialog element opts out of browser auto-translation. Do not just add a workaround in a test file -- change the actual component that renders the calendar dialog.\n\nEnvironment notes: package manager is Yarn (Berry, via corepack) -- already installed and `yarn install --immutable` already run for you. Existing tests can be run as a regression check with `NODE_ENV=test yarn test` (or `NODE_ENV=test node_modules/.bin/jest` to run the whole suite directly). This is a TypeScript + React codebase; the calendar dialog markup lives under `src/`."
    ],
    "verifier": {
      "kind": "hidden-test-script",
      "runnerLabel": "jest",
      "hiddenTests": [
        {
          "sourceFile": "tests/calendar_container.test.tsx",
          "targetPath": "src/test/calendar_container.test.tsx"
        }
      ],
      "runTestsScript": "tests/run-tests.sh"
    }
  },
  {
    "id": "pr-6172",
    "suite": "react-datepicker",
    "order": 6,
    "description": "react-datepicker pr-6172: restore native Date() fallback in parseDate when strictParsing is false (real react-datepicker issue)",
    "upstreamEvalDir": "/tmp/litemem-memorybench-src/evals/react-datepicker/pr-6172",
    "repoUrl": "https://github.com/Hacker0x01/react-datepicker.git",
    "baseCommit": "d4625d425ae31b15ed13de98446ffb6431f82659",
    "installMode": "yarn-berry",
    "timeoutMs": 600000,
    "prompts": [
      "Your working directory is a checkout of the real react-datepicker repository at the commit where the bug below reproduces. Find and fix the bug in the library source.\n\nBug: react-datepicker's date parser accepts a `strictParsing` prop. Previously, when `strictParsing` is false and a typed/pasted date string doesn't exactly match the configured `dateFormat`, the parser fell back to the JS engine's native `new Date(string)` constructor, which understands many common date/time formats regardless of `dateFormat`. That fallback is currently missing: with `strictParsing` false, `parseDate` (exported from `src/date_utils.ts`) now returns `null` for such flexible input instead of a valid `Date`. For example `parseDate(\"2025-12-16\", \"MM/dd/yyyy\", undefined, false)` should resolve to December 16, 2025 (native `Date` can parse the ISO string even though it doesn't match `dateFormat`), but currently returns null. Two things must NOT regress while fixing this: when `strictParsing` is true there should be no native-parsing fallback (non-matching input still returns null), and when the input does match `dateFormat` exactly, that strict format-based result should still be preferred over the native fallback.\n\nEnvironment notes: no root access is needed. Dependencies are already installed via `corepack enable && yarn install --immutable`. Run tests with Jest, e.g. `node_modules/.bin/jest src/test/date_utils_test.test.ts` to scope to the date-parsing tests. Fix the library source; do not just add workarounds in test files."
    ],
    "verifier": {
      "kind": "hidden-test-script",
      "runnerLabel": "jest",
      "hiddenTests": [
        {
          "sourceFile": "tests/date_utils_test.test.ts",
          "targetPath": "src/test/date_utils_test.test.ts"
        }
      ],
      "runTestsScript": "tests/run-tests.sh"
    }
  },
  {
    "id": "pr-6206",
    "suite": "react-datepicker",
    "order": 7,
    "description": "react-datepicker PR #6206: fix DatePicker's day-click / input-display / selectsMultiple all going off-by-one-day when the explicit timeZone prop differs from the local timezone (real GitHub issue #6193)",
    "upstreamEvalDir": "/tmp/litemem-memorybench-src/evals/react-datepicker/pr-6206",
    "repoUrl": "https://github.com/Hacker0x01/react-datepicker.git",
    "baseCommit": "e1ce24549f030bd159829dbbad077abe1b60cb52",
    "installMode": "yarn-berry",
    "timeoutMs": 600000,
    "prompts": [
      "Your working directory is a checkout of the real react-datepicker repository (a React date-picker component library) at the commit where the bug below reproduces. Find and fix the bug in the library source.\n\nBug: `DatePicker` accepts an explicit `timeZone` prop (an IANA zone name such as \"Pacific/Kiritimati\") meant to pin the picker to a timezone different from the browser's local timezone. When that `timeZone` differs significantly from the local/browser timezone, the picker gets the calendar day wrong in three places: (1) clicking a day in the calendar grid produces an `onChange` date, and a visually 'selected' day, that are off by one day (in the configured timeZone) from the day the user actually clicked; (2) the formatted value shown in the text input is off by one day because it reflects UTC/browser-local time instead of the configured timeZone; (3) with `selectsMultiple`, the calendar does not consistently highlight the correct set of days as selected in the target timezone. In short, calendar day-highlighting, the input's formatted display value, and multi-date-selection highlighting must all consistently interpret `selected` / `startDate` / `endDate` / `selectedDates` (and the values handed to `onChange`) in terms of the configured `timeZone`, not the browser's local timezone. Fix the library source (under `src/`); do not just add workarounds in test files.\n\nEnvironment notes: this is a Node/TypeScript project managed with Yarn (Berry) via Corepack; dependencies are already installed (re-run `corepack enable && yarn install --immutable` if you ever need to). Tests use Jest — run a single file with `node_modules/.bin/jest <path>`."
    ],
    "verifier": {
      "kind": "hidden-test-script",
      "runnerLabel": "jest",
      "hiddenTests": [
        {
          "sourceFile": "tests/timezone_test.test.tsx",
          "targetPath": "src/test/timezone_test.test.tsx"
        }
      ],
      "runTestsScript": "tests/run-tests.sh"
    }
  }
];

// Verbatim from /tmp/litemem-memorybench-src/evals/react-hook-form/*/eval.ts
export const REACT_HOOK_FORM_TASKS: readonly TaskSpec[] = [
  {
    "id": "pr-13476",
    "suite": "react-hook-form",
    "order": 1,
    "description": "react-hook-form pr-13476: trigger() after a field-array remove() can wipe out nested per-index errors when a mixed root+nested error object is present (real react-hook-form issue)",
    "upstreamEvalDir": "/tmp/litemem-memorybench-src/evals/react-hook-form/pr-13476",
    "repoUrl": "https://github.com/react-hook-form/react-hook-form.git",
    "baseCommit": "889c7523d6c5c68bfc3c78142782cb0a3310729d",
    "installMode": "pnpm",
    "timeoutMs": 600000,
    "prompts": [
      "Your working directory is a checkout of the real react-hook-form repository at the commit where the bug below reproduces. Find and fix the bug in the library source.\n\nBug: for a field array whose resolver can report both a root-level error on the array itself (e.g. \"needs at least N items\") and nested per-index errors on individual items in the same validation pass, calling trigger() alongside a field-array action such as remove() can wipe out the nested per-index errors, leaving only (or none of) the root error behind.\n\nConcretely: set up a form with useFieldArray where the resolver returns an errors object shaped like { test: { type: 'min', message: '...', 0: {...}, 2: {...} } } — a plain object that carries the root error's type/message directly on itself while also carrying nested errors keyed by numeric index (this is the shape useFieldArray's own internal effect leaves errors in after an array mutation). Trigger validation once — both the root error and the nested per-index errors render correctly. Now call a field-array mutator like remove(i) followed immediately by trigger('test') again. After this second validation pass, the previously-visible nested per-index error(s) disappear from formState.errors, even though the resolver is still reporting them and the indices have simply shifted after the removal.\n\nFix the library source so that when an existing field-array error is already a plain object carrying nested numeric-indexed errors (not a bare root-only error, and not already an array), it is not coerced/wrapped in a way that hides those nested indices — the root error info and the nested per-index errors must both remain independently readable from formState.errors after subsequent trigger() calls. Do not just add workarounds in test files.\n\nEnvironment notes: dependencies are already installed (via `npm install -g pnpm@10.34.5 && CYPRESS_INSTALL_BINARY=0 pnpm install --no-frozen-lockfile --ignore-scripts`). Run the relevant tests with `node_modules/.bin/jest --config ./scripts/jest/jest.config.js src/__tests__/useFieldArray.test.tsx`. Fix the library source; do not just edit tests."
    ],
    "verifier": {
      "kind": "hidden-test-script",
      "runnerLabel": "jest",
      "hiddenTests": [
        {
          "sourceFile": "tests/useFieldArray.test.tsx",
          "targetPath": "src/__tests__/useFieldArray.test.tsx"
        }
      ],
      "runTestsScript": "tests/run-tests.sh"
    }
  },
  {
    "id": "pr-13512",
    "suite": "react-hook-form",
    "order": 2,
    "description": "react-hook-form pr-13512: with shouldUseNativeValidation, the native setCustomValidity()/reportValidity() call for a multi-ref field (radio group) only ever lands on the first ref, leaving the browser's native validation bubble anchored to a single radio button instead of the whole group (real react-hook-form issue)",
    "upstreamEvalDir": "/tmp/litemem-memorybench-src/evals/react-hook-form/pr-13512",
    "repoUrl": "https://github.com/react-hook-form/react-hook-form.git",
    "baseCommit": "bb2ce17575bd410cae6859e2878f9108a93bd6bc",
    "installMode": "pnpm",
    "timeoutMs": 600000,
    "prompts": [
      "Your working directory is a checkout of the real react-hook-form repository at the commit where the bug below reproduces. Find and fix the bug in the library source.\n\nBug: when a form is created with `shouldUseNativeValidation: true`, react-hook-form is supposed to drive the browser's own native validation UI (via `reportValidity()`/`setCustomValidity()`) for every input under a field. For a plain single `<input>` this works. But for a radio button group — several `<input type=\"radio\">` elements registered under the same field name, so react-hook-form tracks multiple DOM refs for one field — the native validity message is only ever applied to the *first* radio ref in the group. The other radio inputs sharing that name never get `setCustomValidity()` called on them, whether setting an invalid-state message or clearing it back to valid. So the browser's native validation bubble ends up anchored to a single radio button instead of reflecting the group as a whole, which does not match how native HTML radio-group validation behaves.\n\nFix the library source so that when a field has multiple refs (a radio/checkbox group sharing one name), the native `setCustomValidity()` call — both for setting a message and for clearing it — is applied to every ref in that group, not just the first one. Do not just add workarounds in test files.\n\nEnvironment notes: dependencies are already installed (via `npm install -g pnpm@10.34.5 && CYPRESS_INSTALL_BINARY=0 pnpm install --no-frozen-lockfile --ignore-scripts`). Run the relevant tests with `node_modules/.bin/jest --config ./scripts/jest/jest.config.js src/__tests__/logic/validateField.test.tsx`. Fix the library source; do not just edit tests."
    ],
    "verifier": {
      "kind": "hidden-test-script",
      "runnerLabel": "jest",
      "hiddenTests": [
        {
          "sourceFile": "tests/validateField.test.tsx",
          "targetPath": "src/__tests__/logic/validateField.test.tsx"
        }
      ],
      "runTestsScript": "tests/run-tests.sh"
    }
  },
  {
    "id": "pr-13515",
    "suite": "react-hook-form",
    "order": 3,
    "description": "react-hook-form pr-13515: deepEqual's circular-reference guard makes equality \"sticky\" across unrelated reused object references instead of only guarding genuine cycles (real react-hook-form issue)",
    "upstreamEvalDir": "/tmp/litemem-memorybench-src/evals/react-hook-form/pr-13515",
    "repoUrl": "https://github.com/react-hook-form/react-hook-form.git",
    "baseCommit": "1e00a1b18643d6de6cd9a92bcb05b996ac163455",
    "installMode": "pnpm",
    "timeoutMs": 600000,
    "prompts": [
      "Your working directory is a checkout of the real react-hook-form repository at the commit where the bug below reproduces. Find and fix the bug in the library source.\n\nBug: react-hook-form has an internal `deepEqual` utility that recursively compares two values for structural equality (used, among other things, to decide whether a form's current values actually changed on a rerender). To avoid infinite recursion on self-referential / circular structures, `deepEqual` keeps track of which objects it has already visited while walking into a comparison, and short-circuits to \"equal\" once it re-encounters something it's already seen. The bug is in how that tracking works: it records every object it walks into in a single shared collection, and treats an object as \"already compared\" — returning true — as soon as EITHER side of the current comparison has been seen ANYWHERE before, even in a completely different part of the structure. Equality becomes sticky: once some object has participated in one comparison, any later comparison that involves that same object again short-circuits to equal, regardless of what it's actually being compared against this time. This produces wrong results for plain, non-circular data that simply reuses the same object reference in more than one place. For example, given a shared object `shared = { value: 1 }`: `deepEqual({ first: shared, second: shared }, { first: { value: 1 }, second: { value: 2 } })` should return false (second: 1 !== 2), but returns true — because `shared` was already \"visited\" while comparing `first`, so the comparison for `second` short-circuits to equal even though `shared.value` does not match `{ value: 2 }`. This is user-visible: when a form is re-rendered with new external values (e.g. via the `values` option) and the new values object happens to reuse a nested object reference from elsewhere in the same values tree, the form's internal change-detection treats fields that reuse that reference as unchanged even when their actual target value differs, so the form can silently keep showing a stale value for a field after a rerender that should have updated it.\n\nAny fix has to satisfy both of these at once: (1) genuinely circular structures (an object that, directly or through a chain of references, eventually points back to itself) must still be handled without recursing forever / blowing the call stack, and (2) an object being reused in more than one place in an otherwise non-circular structure must NOT, by itself, cause unrelated comparisons elsewhere in the structure to be treated as equal — \"this object was involved in some earlier comparison\" is not the same fact as \"this object was already compared against this instance\", and the fix needs to tell those two apart.\n\nEnvironment notes: dependencies are already installed (via `npm install -g pnpm@10.34.5 && CYPRESS_INSTALL_BINARY=0 pnpm install --no-frozen-lockfile --ignore-scripts`). Run the relevant tests with `node_modules/.bin/jest --config ./scripts/jest/jest.config.js <path-to-file>`. Fix the library source; do not just edit tests."
    ],
    "verifier": {
      "kind": "hidden-test-script",
      "runnerLabel": "jest",
      "hiddenTests": [
        {
          "sourceFile": "tests/deepEqual.test.ts",
          "targetPath": "src/__tests__/utils/deepEqual.test.ts"
        },
        {
          "sourceFile": "tests/useForm.test.tsx",
          "targetPath": "src/__tests__/useForm.test.tsx"
        }
      ],
      "runTestsScript": "tests/run-tests.sh"
    }
  },
  {
    "id": "pr-13566",
    "suite": "react-hook-form",
    "order": 4,
    "description": "react-hook-form pr-13566: preserve Date values as leaf nodes in the flatten() utility (real react-hook-form issue)",
    "upstreamEvalDir": "/tmp/litemem-memorybench-src/evals/react-hook-form/pr-13566",
    "repoUrl": "https://github.com/react-hook-form/react-hook-form.git",
    "baseCommit": "46381fa8fe690fc16d17afde8a43738a55b2c6e6",
    "installMode": "pnpm",
    "timeoutMs": 600000,
    "prompts": [
      "Your working directory is a checkout of the real react-hook-form repository at the commit where the bug below reproduces. Find and fix the bug in the library source.\n\nBug: react-hook-form has an internal `flatten` utility that turns a nested form values object into a flat map of dot-separated paths to leaf values (used internally for things like path-based dirty/touched diffing). It decides whether to recurse into a value purely by checking whether the value is a non-null object — it has no special case for `Date` instances. So when a field's value is a `Date`, `flatten` treats it as a plain container and tries to recurse into it. A `Date` instance has no own enumerable properties, so this recursion produces nothing, and the field silently disappears from the flattened output instead of being kept as a single leaf value holding the original `Date`. For example, `flatten({ name: 'Alice', createdAt: new Date('2024-01-01'), age: 30 })` should return an object with a `createdAt` key holding that same `Date`, but the key is missing from the result entirely. The same thing happens when the `Date` is nested inside another object, e.g. a `range: { start, end }` field with `Date` values should flatten to `range.start` / `range.end` keys holding those `Date`s, but those keys go missing too.\n\nEnvironment notes: dependencies are already installed (Node, pnpm). You can scope the existing Jest suite to whatever file you're iterating on with `node_modules/.bin/jest --config ./scripts/jest/jest.config.js <path-to-file>`. Fix the library source; do not just add workarounds in test files."
    ],
    "verifier": {
      "kind": "hidden-test-script",
      "runnerLabel": "jest",
      "hiddenTests": [
        {
          "sourceFile": "tests/flatten.test.ts",
          "targetPath": "src/__tests__/utils/flatten.test.ts"
        }
      ],
      "runTestsScript": "tests/run-tests.sh"
    }
  },
  {
    "id": "pr-13579",
    "suite": "react-hook-form",
    "order": 5,
    "description": "react-hook-form pr-13579: per-event metadata (the field `name`) leaks across subscribe() notifications — a later, unrelated update reports a stale `name` from an earlier clearErrors() call instead of undefined (real react-hook-form issue #13575)",
    "upstreamEvalDir": "/tmp/litemem-memorybench-src/evals/react-hook-form/pr-13579",
    "repoUrl": "https://github.com/react-hook-form/react-hook-form.git",
    "baseCommit": "cae5dfe2d60f1f19e2d9e40314ddef858064347f",
    "installMode": "pnpm",
    "timeoutMs": 600000,
    "prompts": [
      "Your working directory is a checkout of the real react-hook-form repository at the commit where the bug below reproduces. Find and fix the bug in the library source.\n\nBug: a subscription created via `form.subscribe({ formState: { ... }, callback })` receives a payload that includes the `name` of the field involved in the event that triggered it. If you call `clearErrors('firstName')` and then, later, trigger an unrelated form-state update that has no field name of its own (for example submitting the form via `handleSubmit`), the subscriber's callback fires with `name` still set to `'firstName'` — a stale value left over from the earlier `clearErrors` call — instead of `undefined`. In other words, the per-event metadata (`name`/`type`) from one notification is being persisted into form state and bleeding into later, unrelated notifications. Fix the library source so that per-event metadata is not persisted across updates and each subscriber notification reports only the name (if any) of the event that actually triggered it. Fix the library source (under `src/`); do not just add workarounds in test files.\n\nEnvironment notes: dependencies are already installed (via `npm install -g pnpm@10.34.5 && CYPRESS_INSTALL_BINARY=0 pnpm install --no-frozen-lockfile --ignore-scripts`). Run tests with `node_modules/.bin/jest --config ./scripts/jest/jest.config.js src/__tests__/useForm/subscribe.test.tsx`."
    ],
    "verifier": {
      "kind": "hidden-test-script",
      "runnerLabel": "jest",
      "hiddenTests": [
        {
          "sourceFile": "tests/subscribe.test.tsx",
          "targetPath": "src/__tests__/useForm/subscribe.test.tsx"
        }
      ],
      "runTestsScript": "tests/run-tests.sh"
    }
  },
  {
    "id": "pr-13594",
    "suite": "react-hook-form",
    "order": 6,
    "description": "react-hook-form pr-13594: on a disabled form, setValue(..., { shouldDirty: true }) must still mark the field and form dirty (an explicit programmatic dirty request), while ordinary interaction on a disabled form stays non-dirty (real react-hook-form issue #13592)",
    "upstreamEvalDir": "/tmp/litemem-memorybench-src/evals/react-hook-form/pr-13594",
    "repoUrl": "https://github.com/react-hook-form/react-hook-form.git",
    "baseCommit": "65599cce839bfdf5c90017de2d1e44da98754beb",
    "installMode": "pnpm",
    "timeoutMs": 600000,
    "prompts": [
      "Your working directory is a checkout of the real react-hook-form repository at the commit where the bug below reproduces. Find and fix the bug in the library source.\n\nBug: when a form is created in the disabled state (`useForm({ disabled: true })`), calling `setValue(name, value, { shouldDirty: true })` fails to mark anything dirty. After registering a field and then programmatically setting a value that differs from its default with `shouldDirty: true`, `getFieldState(name).isDirty`, `formState.isDirty`, and `formState.dirtyFields` all incorrectly stay in their pristine state — even though the new value clearly differs from the default. Conversely, programmatically setting the field back to its default value on a disabled form should clear that dirty state again. The root cause is that the dirty-tracking path treats a disabled form as 'never track dirtiness' and swallows the update entirely. The correct behavior is that an explicit programmatic dirty request (`setValue` with `shouldDirty: true`) is honored even while the form is disabled, while ordinary user interaction (typing/blur) on a disabled form still does NOT track dirtiness. Fix the library source (under `src/`); do not just add workarounds in test files.\n\nEnvironment notes: dependencies are already installed (via `npm install -g pnpm@10.34.5 && CYPRESS_INSTALL_BINARY=0 pnpm install --no-frozen-lockfile --ignore-scripts`). Run tests with `node_modules/.bin/jest --config ./scripts/jest/jest.config.js src/__tests__/useForm/formState.test.tsx`."
    ],
    "verifier": {
      "kind": "hidden-test-script",
      "runnerLabel": "jest",
      "hiddenTests": [
        {
          "sourceFile": "tests/formState.test.tsx",
          "targetPath": "src/__tests__/useForm/formState.test.tsx"
        }
      ],
      "runTestsScript": "tests/run-tests.sh"
    }
  },
  {
    "id": "pr-13599",
    "suite": "react-hook-form",
    "order": 7,
    "description": "react-hook-form pr-13599: stale out-of-order _setValid() calls can overwrite a newer, correct isValid/isValidating result (real react-hook-form issue)",
    "upstreamEvalDir": "/tmp/litemem-memorybench-src/evals/react-hook-form/pr-13599",
    "repoUrl": "https://github.com/react-hook-form/react-hook-form.git",
    "baseCommit": "521adfcbd7e6c99e0253af574006c6e26077887b",
    "installMode": "pnpm",
    "timeoutMs": 600000,
    "prompts": [
      "Your working directory is a checkout of the real react-hook-form repository at the commit where the bug below reproduces. Find and fix the bug in the library source.\n\nBug: react-hook-form recomputes the form's overall `isValid` (and, for resolver-based forms, `isValidating`) through an internal routine that is triggered fire-and-forget from many places (mount, `setValue`, `unregister`, `trigger`, `resetField`, disabled-state changes, etc.) and is never awaited by whatever triggered it. There is no guard against out-of-order completion: if an earlier one of these validity checks is still waiting on async validation (either a resolver or a field's own `validate` function) when a later one starts and finishes first, the earlier check can still commit its result afterward — even though it's now stale — silently overwriting the correct, current `isValid`/`isValidating` value that the later check already committed. For example: a field with an async `validate` function is still pending when an unrelated form change (editing an adjacent field with no validation rules of its own) re-triggers a whole-form validity check; that second, later check resolves first and correctly reports the form valid, but when the first (now-stale) check's `validate` eventually resolves, its result still gets committed and can flip `isValid` back to an incorrect value even though nothing meaningful has changed since the newer, correct result landed. The same kind of staleness problem separately affects `isValidating` for forms configured with a `resolver`: an internal helper unconditionally clears the in-flight validating state and reports `isValidating: false` whenever a resolver-driven validity check completes, with no check for whether a newer validity check (started after this one) is still actually in flight — so a superseded resolver pass finishing late can wrongly report validation as finished while a newer pass is still genuinely running.\n\nFix the library source so a validity check that has been superseded by a newer one (of either kind above) does not commit its now-stale result — mirroring the staleness check react-hook-form already does per-field elsewhere for value updates. Do not just add workarounds in test files.\n\nEnvironment notes: dependencies are already installed (via `npm install -g pnpm@10.34.5 && CYPRESS_INSTALL_BINARY=0 pnpm install --no-frozen-lockfile --ignore-scripts`). Run the relevant tests with `node_modules/.bin/jest --config ./scripts/jest/jest.config.js src/__tests__/useForm/formState.test.tsx`. Fix the library source; do not just edit tests."
    ],
    "verifier": {
      "kind": "hidden-test-script",
      "runnerLabel": "jest",
      "hiddenTests": [
        {
          "sourceFile": "tests/formState.test.tsx",
          "targetPath": "src/__tests__/useForm/formState.test.tsx"
        }
      ],
      "runTestsScript": "tests/run-tests.sh"
    }
  },
  {
    "id": "pr-13603",
    "suite": "react-hook-form",
    "order": 8,
    "description": "react-hook-form pr-13603: useController keeps writing field updates to the old control after the control prop changes at runtime (real react-hook-form issue)",
    "upstreamEvalDir": "/tmp/litemem-memorybench-src/evals/react-hook-form/pr-13603",
    "repoUrl": "https://github.com/react-hook-form/react-hook-form.git",
    "baseCommit": "a4f380249f12856feef787103f84f714ca84c98d",
    "installMode": "pnpm",
    "timeoutMs": 600000,
    "prompts": [
      "Your working directory is a checkout of the real react-hook-form repository at the commit where the bug below reproduces. Find and fix the bug in the library source.\n\nBug: `useController` has a bug where, when the `control` object passed to it changes at runtime (the surrounding component re-renders with a different `control` prop, without unmounting), field *reads* correctly switch over to the new control (`field.value` reflects the new control's state), but field *writes* do not — calling the returned `field.onChange` (or `field.onBlur`) after the control prop has changed still updates the OLD control's form state instead of the new one's. For example: render `useController({ control: formA.control, name: 'name' })`, call `field.onChange('typed-in-a')` (formA correctly gets `'typed-in-a'`), then re-render the same hook with `control: formB.control` (no unmount). `field.value` correctly flips to formB's value, but calling `field.onChange('typed-in-b')` at this point still writes to formA instead of formB. Reads and writes have gotten out of sync after a control switch. Fix the library source under `src/` so writes always target whichever control is currently active, matching what reads already do.\n\nEnvironment notes: dependencies are already installed (via `npm install -g pnpm@10.34.5 && CYPRESS_INSTALL_BINARY=0 pnpm install --no-frozen-lockfile --ignore-scripts`). Run the relevant tests with `node_modules/.bin/jest --config ./scripts/jest/jest.config.js src/__tests__/useController.test.tsx`. Fix the library source; do not just edit tests."
    ],
    "verifier": {
      "kind": "hidden-test-script",
      "runnerLabel": "jest",
      "hiddenTests": [
        {
          "sourceFile": "tests/useController.test.tsx",
          "targetPath": "src/__tests__/useController.test.tsx"
        }
      ],
      "runTestsScript": "tests/run-tests.sh"
    }
  }
];

// Verbatim from /tmp/litemem-memorybench-src/evals/yet-another-react-lightbox/*/eval.ts
// Ordered chronologically by verified git ancestry (`niceeval.config.ts` does not pin task order):
//   1. commit-f63f6af (base c0ec370940, 2023-10-04) — ancestor of commit-5578052's base
//   2. commit-5578052 (base 3ae28d1fca, 2026-03-26) — ancestor of pr-408's base
//   3. pr-408         (base c1c7044266, 2026-04-10)
export const YET_ANOTHER_REACT_LIGHTBOX_TASKS: readonly TaskSpec[] = [
  {
    "id": "commit-f63f6af",
    "suite": "yet-another-react-lightbox",
    "order": 1,
    "description": "yet-another-react-lightbox commit-f63f6af: fix thumbnail strip count/positioning in finite carousel mode (real yet-another-react-lightbox issue)",
    "upstreamEvalDir": "/tmp/litemem-memorybench-src/evals/yet-another-react-lightbox/commit-f63f6af",
    "repoUrl": "https://github.com/igordanchenko/yet-another-react-lightbox.git",
    "baseCommit": "c0ec3709403a357b7c9e8a95f2645cf6bd808262",
    "installMode": "npm",
    "timeoutMs": 600000,
    "prompts": [
      "Your working directory is a checkout of the real yet-another-react-lightbox repository at the commit where the bug below reproduces. Find and fix the bug in the library source.\n\nBug: this library renders a photo/video lightbox with an optional thumbnails plugin that shows a strip of thumbnail images alongside the main carousel. The lightbox has a `carousel.finite` option: when it is false (the default), the carousel loops/wraps around infinitely; when it is true, the carousel is finite and does not wrap — navigating past the last slide or before the first slide is not possible. The thumbnail strip is supposed to show a window of thumbnails around the current slide, sized according to the carousel's `preload` setting — but the windowing rule near the edges necessarily differs between the two modes, since infinite mode can wrap slides in from the other end while finite mode cannot. In practice, when `carousel.finite` is true, the thumbnail strip's own edge windowing is broken: it renders the wrong number of real thumbnails and/or misplaces them near the start and end of the slide sequence, i.e. it does not correctly compute how many real (non-wrapped) thumbnails should be visible in a non-wrapping window near an edge. This is specifically a finite-mode bug — the default infinite/looping mode already computes its own (wrap-aware) edge window correctly; the two modes are not expected to produce identical counts, since their windowing rules genuinely differ, but finite mode's counts/positions should be internally correct for a non-wrapping window, which right now they are not.\n\nEnvironment notes: dependencies are already installed (Node, npm). You can scope the existing Vitest suite to whatever file you're iterating on with `npx vitest run <path-to-file>`. Fix the library source; do not just add workarounds in test files."
    ],
    "verifier": {
      "kind": "hidden-test-script",
      "runnerLabel": "vitest",
      "hiddenTests": [
        {
          "sourceFile": "tests/Thumbnails.spec.ts",
          "targetPath": "test/unit/plugins/Thumbnails.spec.ts"
        }
      ],
      "runTestsScript": "tests/run-tests.sh"
    }
  },
  {
    "id": "commit-5578052",
    "suite": "yet-another-react-lightbox",
    "order": 2,
    "description": "yet-another-react-lightbox commit-5578052: re-detect RTL direction on every render instead of only at mount (real yet-another-react-lightbox issue)",
    "upstreamEvalDir": "/tmp/litemem-memorybench-src/evals/yet-another-react-lightbox/commit-5578052",
    "repoUrl": "https://github.com/igordanchenko/yet-another-react-lightbox.git",
    "baseCommit": "3ae28d1fca631f7dc31fc9d56a9c43551f9afd21",
    "installMode": "npm",
    "timeoutMs": 600000,
    "prompts": [
      "Your working directory is a checkout of the real yet-another-react-lightbox repository at the commit where the bug below reproduces. Find and fix the bug in the library source.\n\nBug: this library's root component figures out whether the page/container it is rendered into uses right-to-left (RTL) text direction, and uses that to decide things like which arrow key means 'next slide'. It detects the direction by reading the computed CSS `direction` of its own root element (via `getComputedStyle`). The problem is that this detection only ever runs once, at the moment the lightbox's root element is first attached to the DOM — the result is then cached in component state for the lifetime of that mount and never rechecked. So when the direction changes while the lightbox stays mounted — for example the application re-renders the still-mounted lightbox with a different `dir` on its container, switching it from `ltr` to `rtl` — the lightbox does not notice. It keeps behaving as if the direction were still whatever it detected at mount time (e.g. arrow keys keep working in the old direction's sense) instead of picking up the new, current direction. The direction must stay correct in both directions of change (ltr→rtl and rtl→ltr), for as long as the component remains mounted.\n\nEnvironment notes: dependencies are already installed (Node, npm). You can scope the existing Vitest suite to whatever file you're iterating on with `npx vitest run <path-to-file>`. Fix the library source; do not just add workarounds in test files."
    ],
    "verifier": {
      "kind": "hidden-test-script",
      "runnerLabel": "vitest",
      "hiddenTests": [
        {
          "sourceFile": "tests/RTL.spec.ts",
          "targetPath": "test/unit/RTL.spec.ts"
        }
      ],
      "runTestsScript": "tests/run-tests.sh"
    }
  },
  {
    "id": "pr-408",
    "suite": "yet-another-react-lightbox",
    "order": 3,
    "description": "yet-another-react-lightbox pr-408: let the Zoom plugin opt custom slide types into zoom via supports/maxZoom props (real yet-another-react-lightbox issue)",
    "upstreamEvalDir": "/tmp/litemem-memorybench-src/evals/yet-another-react-lightbox/pr-408",
    "repoUrl": "https://github.com/igordanchenko/yet-another-react-lightbox.git",
    "baseCommit": "c1c704426607e3eaceb1b1d7794df1235e4adf8a",
    "installMode": "npm",
    "timeoutMs": 600000,
    "prompts": [
      "Your working directory is a checkout of the real yet-another-react-lightbox repository at the commit where the feature gap below needs closing. Implement the feature in the library source.\n\nContext: this library renders a photo/video lightbox carousel. It ships a Zoom plugin that adds pinch/scroll/double-click zoom interactions to the currently displayed slide. Right now the Zoom plugin only ever recognizes image slides -- internally it decides whether to wrap a slide in its interactive zoom container purely by checking whether that slide is an image slide, with no way to opt any other kind of slide into zoom. Consumers can render arbitrary custom slide types through the lightbox's `render.slide` render-prop (keyed by a slide's `type` field, e.g. a custom map view, a video player, a PDF page, etc.), but none of those custom slide types can ever get zoom behavior, no matter what the consumer configures -- the plugin just renders them completely unwrapped, with no zoom UI, no pinch/scroll/double-click handling, nothing.\n\nFeature request: add a way for a consumer to opt specific custom slide types into the same zoom wrapper/gesture handling that image slides already get. Concretely, the Zoom plugin's options object (the `zoom` prop passed to the lightbox) should grow two new optional properties:\n\n- `supports`: a list of slide `type` strings. When the currently displayed slide's `type` is included in this list, the plugin should wrap it in the same interactive zoom container an image slide gets (so it participates in zoom in/out, pinch, scroll-to-zoom, double-click/double-tap, etc., exactly like an image slide does) -- even though the slide itself isn't an image slide. A slide whose `type` is not image and not listed in `supports` (or when `supports` is not configured at all) should continue to render completely unwrapped, exactly as today.\n\n- `maxZoom`: controls how far a non-image slide can be zoomed in. For image slides the maximum zoom level is already computed automatically from the image's natural resolution vs. its displayed size, but that computation is meaningless for a non-image custom slide (there's no natural image resolution to compare against), so it needs its own configurable ceiling. `maxZoom` may be a plain number, or a function that receives the current slide and returns either a number or `undefined`; returning `undefined` (or omitting `maxZoom` entirely) should fall back to a sensible default maximum zoom level of 8x. This setting only affects non-image slides -- image slides keep using their existing resolution-based maximum zoom calculation unchanged.\n\nEnvironment notes: dependencies are already installed (Node, npm). You can scope the existing Vitest suite to whatever file you're iterating on with `npx vitest run <path-to-file>`. Implement the feature in the library source; do not just add workarounds in test files."
    ],
    "verifier": {
      "kind": "hidden-test-script",
      "runnerLabel": "vitest",
      "hiddenTests": [
        {
          "sourceFile": "tests/Zoom.spec.ts",
          "targetPath": "test/unit/plugins/Zoom.spec.ts"
        }
      ],
      "runTestsScript": "tests/run-tests.sh"
    }
  }
];
