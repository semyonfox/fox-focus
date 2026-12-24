import { lazy } from "react";

// views that are not on the Today page load on demand, and are fetched on idle so switching stays instant
const loadCalendar = () => import("./calendar.tsx");
const loadIntegrations = () => import("./integrations.tsx");
const loadAssistants = () => import("./assistants-page.tsx");
const loadWorkInbox = () => import("./work-inbox-view.tsx");
const loadTaskBoards = () => import("./task-boards-view.tsx");
const loadInboxTiming = () => import("./inbox-timing.tsx");
const loadReviewDecision = () => import("./review-decision.tsx");
export const Calendar = lazy(() => loadCalendar().then((module) => ({ default: module.Calendar })));
export const IntegrationsDrawer = lazy(() => loadIntegrations().then((module) => ({ default: module.IntegrationsDrawer })));
export const AssistantsPage = lazy(() => loadAssistants().then((module) => ({ default: module.AssistantsPage })));
export const WorkInboxView = lazy(() => loadWorkInbox().then((module) => ({ default: module.WorkInboxView })));
export const TaskBoards = lazy(() => loadTaskBoards().then((module) => ({ default: module.TaskBoards })));
export const InboxTiming = lazy(() => loadInboxTiming().then((module) => ({ default: module.InboxTiming })));
export const ReviewDecision = lazy(() => loadReviewDecision().then((module) => ({ default: module.ReviewDecision })));

export const preloadViews = () => Promise.all([loadCalendar(), loadIntegrations(), loadAssistants(), loadWorkInbox(), loadTaskBoards(), loadInboxTiming(), loadReviewDecision()]);
