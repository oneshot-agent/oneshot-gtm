/**
 * The demo's call data. The site capture builds its call fixtures from this,
 * so a reused demo home's own calls never reach the public tree. Every number
 * is in the NANP fiction range (555-0100 to 555-0199); the seed checks each id
 * still names the same cast member.
 */
import type { CallBrief, CallOutcome } from "@oneshot-gtm/shared-types";

export interface DemoCallPerson {
  prospectId: number;
  /** The cast member's email: the seed refuses the data if the id no longer names them. */
  email: string;
  /** E.164, in the fiction range (`isFictionPhone`). */
  phone: string;
  /** Their cadence's play: the brief is saved for it, as callBriefFor reads it. */
  playName: string;
  brief: CallBrief;
  /** A call the founder logged, when there is one. */
  call?: {
    outcome: CallOutcome;
    note: string;
    durationSec: number | null;
    /** Days before the seed anchor, and the UTC time of day it started. */
    daysAgo: number;
    hour: number;
    minute: number;
  };
}

/** +1, an area code, then 555-0100 through 555-0199: reserved for fiction. */
const FICTION_E164 = /^\+1[2-9]\d{2}55501\d{2}$/;

export function isFictionPhone(phone: string): boolean {
  return FICTION_E164.test(phone);
}

/** When a seeded call started, ISO, as `recordCall` writes it. */
export function demoCallStartedAt(anchor: Date, call: NonNullable<DemoCallPerson["call"]>): string {
  const d = new Date(anchor.getTime() - call.daysAgo * 86_400_000);
  d.setUTCHours(call.hour, call.minute, 0, 0);
  return d.toISOString();
}

export const DEMO_CALLS: readonly DemoCallPerson[] = [
  {
    prospectId: 2,
    email: "sam@beacon.run",
    phone: "+14155550142",
    playName: "show-hn",
    brief: {
      context: [
        { label: "Last email sent", text: "Beacon + background job traces" },
        { label: "Profile", text: "https://linkedin.com/in/sam-builder-fake" },
        {
          label: "Research angle",
          text: "Show HN: distributed cron with at-least-once semantics; shipped v1 with no dashboard on purpose.",
        },
      ],
      objective: "Learn how Beacon works out what a duplicated cron run did.",
      hypothesis: "Does at-least-once delivery leave them guessing which run did the work?",
      technique: "dos",
      opener:
        "Hey Sam, it's Mira over at Tracepoint. I know I'm catching you out of the blue here, do you mind if I grab half a minute? I'll tell you why I called and you can let me know if it's relevant or not.",
      interrupt: "Appreciate that. Remind me, does Tracepoint ring a bell at all?",
      contract: "No worries. Feel free to cut me off if worker tracing isn't in your wheelhouse.",
      background:
        "Quick background on us, we trace background jobs and retries with one worker import and no sidecar.",
      relevance:
        "At-least-once means some runs fire twice, and you shipped v1 without a dashboard.",
      problem: "When a run fires twice or stalls, nothing shows which attempt did what.",
      offer:
        "One import in a Beacon worker links every run and retry into one trace, or if you want to keep it high level, we can share what breaks first on at-least-once queues.",
      questions: [
        "When a scheduled run misbehaves today, how do you work out what happened?",
        "Who looks first when a user reports a missed run?",
        "Would traces help you more inside Beacon or for your users' jobs?",
      ],
      objections: [
        {
          objection: "Busy right now",
          answer: "Understood. I can call back when it suits you.",
          followUp: "Is later this week better?",
        },
        {
          objection: "Just send an email",
          answer:
            "I can make it easy on you. I'll send an email calendar invite as a placeholder so we don't play phone tag, and if a fire pops up you can just propose a new time.",
          followUp: "Is that fair, or would you rather I just email the architecture notes?",
        },
        {
          objection: "We log everything already",
          answer: "Logs tell you a run happened. A trace shows each attempt and how they connect.",
          followUp: "How long does a bad run take to piece together from logs?",
        },
        {
          objection: "Too early for us",
          answer: "Fair. Shipping without a dashboard was a deliberate call.",
          followUp: "What would make tracing worth adding?",
        },
      ],
      close:
        "Would you be completely opposed to a brief preliminary intro chat so you can see the one-import trace setup, and either keep us in your back pocket or try it on one queue?",
      confirmation:
        "What time zone are you in, and is sam@beacon.run best? I'll send the invite now. Feel free to hit accept once you see it, and you can move it anytime.",
      postBookQuestion:
        "Last thing so we make that chat useful. What's your biggest reliability headache on Beacon's cron runs right now?",
      voicemail:
        "Hi Sam, Mira from Tracepoint. I wrote after your Show HN post about distributed cron. Tracepoint links every run and retry into one trace with a single import. I'll follow up by email.",
      gatekeeper: null,
    },
  },
  {
    prospectId: 4,
    email: "jordan@acmedata.io",
    phone: "+12065550117",
    playName: "job-change",
    brief: {
      context: [
        { label: "Last email sent", text: "Acme Data + background job traces" },
        { label: "Profile", text: "https://linkedin.com/in/jordan-lee-fake" },
        { label: "Research angle", text: "New Head of Platform, first 90 days, owns reliability." },
      ],
      objective: "Find out what reliability work Jordan has picked for the first quarter.",
      hypothesis: "Are background jobs part of the reliability remit, or owned by product teams?",
      technique: "pbo",
      opener:
        "Hi Jordan, it's Mira over at Tracepoint. I emailed you a few days ago about your new platform role. Do you have 30 seconds, and you can tell me if it's relevant?",
      relevance: "A new platform lead usually inherits the job queues along with everything else.",
      problem: "A failed job can look fine in the logs, so the first incident review starts blind.",
      offer:
        "One import per worker gives you a trace for every job, so the first review has something to follow.",
      questions: [
        "How do you find out today why a background job failed?",
        "Do the queues sit with your team or with the product teams?",
        "What's at the top of your list for the first quarter?",
      ],
      objections: [
        {
          objection: "Still settling in",
          answer: "Makes sense. I'm not asking for a decision, just how jobs are run today.",
          followUp: "Would a call next month be more useful?",
        },
        {
          objection: "Not my area",
          answer: "Thanks for saying so. I'd rather reach whoever owns the job queues.",
          followUp: "Who should I talk to?",
        },
        {
          objection: "Budget is set for the year",
          answer: "Understood. Pricing is per job traced, so a trial on one queue stays small.",
          followUp: "When does planning open again?",
        },
      ],
      close: "If it's useful, I'll send a short note on how teams trace one queue first.",
      confirmation: "So I'll send that note by email. Should I copy anyone on your team?",
      voicemail:
        "Hi Jordan, Mira from Tracepoint. I wrote about tracing background jobs for your new platform team. One import per worker, no sidecar. I'll follow up by email.",
      gatekeeper: null,
    },
    call: {
      outcome: "voicemail",
      note: "Left the short voicemail. Try again Thursday morning his time.",
      durationSec: 34,
      daysAgo: 2,
      hour: 17,
      minute: 10,
    },
  },
  {
    prospectId: 7,
    email: "lena@sift.works",
    phone: "+16465550163",
    playName: "hiring-signal",
    brief: {
      context: [
        { label: "Last email sent", text: "Re: Sift + background job traces" },
        { label: "Profile", text: "https://linkedin.com/in/lena-fischer-fake" },
        {
          label: "Research angle",
          text: "Open role for a Founding Reliability Engineer; first project is background-job visibility.",
        },
      ],
      objective: "Learn whether job visibility is being solved before the hire starts.",
      hypothesis: "Is Lena covering the reliability work herself until the role is filled?",
      technique: "context",
      opener:
        "Hi Lena, it's Mira over at Tracepoint. Your reliability engineer listing puts background-job visibility as the first project. Can I share the quick rundown on how teams cover that before the hire starts?",
      relevance: "The job post names background-job visibility as the first project for that hire.",
      problem: "Until someone starts, a failed job is still something you dig out of the logs.",
      offer:
        "One import per worker gives every job a trace now, and the new hire starts with history to read.",
      questions: [
        "When a job fails today, who finds out first, and how?",
        "Are you covering that work until the role is filled?",
        "What would the new hire need on day one?",
      ],
      objections: [
        {
          objection: "Waiting for the hire",
          answer: "That's reasonable. Some teams prefer the new person to pick the tools.",
          followUp: "When do you expect them to start?",
        },
        {
          objection: "Just send an email",
          answer: "Sure. I'll send a short note on what setup involves.",
          followUp: "Which queue would you look at first?",
        },
        {
          objection: "We're building our own",
          answer:
            "Makes sense for a small team. Retries linking back to earlier attempts tends to be the hard part.",
          followUp: "How far along is it?",
        },
      ],
      close: "If useful, I'll send the architecture notes so you and the new hire can judge it.",
      confirmation: "I'll email those notes today. Is this the right address?",
      voicemail:
        "Hi Lena, Mira from Tracepoint. I saw Sift's reliability role starts with background-job visibility. Tracepoint traces every job with one import. I'll follow up by email.",
      gatekeeper: null,
    },
    call: {
      outcome: "no_answer",
      note: "Rang out, no voicemail box set up.",
      durationSec: null,
      daysAgo: 1,
      hour: 15,
      minute: 20,
    },
  },
  {
    prospectId: 9,
    email: "hana@obsidianflow.io",
    phone: "+14155550188",
    playName: "luma-events",
    brief: {
      context: [
        { label: "Last email sent", text: "Obsidian Flow + background job traces" },
        { label: "Profile", text: "https://linkedin.com/in/hana-sato-fake" },
        {
          label: "Research angle",
          text: "Hosting an AI-infra meetup next week; the listing calls their pipeline 'mostly cron and hope'.",
        },
      ],
      objective: "Learn which part of the pipeline Hana trusts least.",
      hypothesis: "Is the pain the cron jobs themselves or what runs after them?",
      technique: "question",
      opener:
        "Hi Hana, it's Mira over at Tracepoint. When a cron job fails quietly in Obsidian Flow's pipeline today, who actually owns tracing which step broke?",
      relevance: "Your listing describes the pipeline as mostly cron and hope.",
      problem: "When a cron job fails quietly, the steps after it run on stale data.",
      offer: "One import per worker traces each job, so a quiet failure shows up where it started.",
      questions: [
        "When a pipeline run goes wrong today, how do you find the step that broke?",
        "Which part of the pipeline do you trust least?",
        "Who gets paged when it breaks?",
      ],
      objections: [
        {
          objection: "Busy with the event",
          answer: "Of course. I'll call after it's done.",
          followUp: "Is the week after better?",
        },
        {
          objection: "It's mostly a joke",
          answer: "Fair enough. Most cron setups work until the night one doesn't.",
          followUp: "When did that last happen?",
        },
        {
          objection: "Send something to read",
          answer: "Will do. I'll keep it to how one queue gets traced.",
          followUp: "Which queue would you start with?",
        },
      ],
      close: "If it's useful, I'll send the architecture notes before the meetup.",
      confirmation: "I'll send those by email today. Is this the right address?",
      voicemail:
        "Hi Hana, Mira from Tracepoint. I wrote about the pipeline you described in your meetup listing. Tracepoint traces each job with one import. I'll follow up by email.",
      gatekeeper: null,
    },
  },
  {
    prospectId: 12,
    email: "owen@pinch.dev",
    phone: "+15125550129",
    playName: "job-change",
    brief: {
      context: [
        { label: "Last email sent", text: "Re: Pinch + background job traces" },
        { label: "Profile", text: "https://linkedin.com/in/owen-byrne-fake" },
        {
          label: "Research angle",
          text: "New Director of Engineering, came from an observability vendor.",
        },
      ],
      objective: "Find out whether job tracing is on Owen's first-quarter list.",
      hypothesis: "Does Pinch have tracing for its web tier but not for its workers?",
      technique: "value",
      opener:
        "Hi Owen, it's Mira over at Tracepoint. We help engineering teams trace failed background jobs and retries with one worker import and no sidecar. Okay if I share how?",
      relevance: "You've worked with good tracing before, and new roles often start without it.",
      problem: "Workers without traces turn a failed job into an afternoon of log reading.",
      offer: "One import per worker gives Pinch a trace for every job, retries included.",
      questions: [
        "How does Pinch find out why a background job failed today?",
        "Is tracing for the workers on your list for next month?",
        "Who would own setting it up?",
      ],
      objections: [
        {
          objection: "We have tracing already",
          answer: "Good. Most setups cover the web tier but stop at the worker.",
          followUp: "Do your traces follow a job through its retries?",
        },
        {
          objection: "Talk to my platform lead",
          answer: "Will do. I'd rather speak to whoever owns it.",
          followUp: "Who's the best person?",
        },
        {
          objection: "Not this quarter",
          answer: "Understood. I'll stay out of your inbox until then.",
          followUp: "When should I check back?",
        },
      ],
      close: "If it helps, I'll send a short note on tracing one worker queue first.",
      confirmation: "I'll send that by email. Is the address I wrote to the right one?",
      voicemail:
        "Hi Owen, Mira from Tracepoint. I wrote when you joined Pinch, about tracing background jobs with one import per worker. I'll follow up by email.",
      gatekeeper: "Could you put me through to Owen Byrne, or whoever leads engineering?",
    },
  },
  {
    prospectId: 14,
    email: "nils@fenwick.sh",
    phone: "+13035550174",
    playName: "podcast-guest",
    brief: {
      context: [
        {
          label: "Email reply",
          text: "Three days, and we still do not really know what happened on day one. I am not in a hurry to relive it, but I am in a hurry to not repeat it. What does setup actually look like on a Celery fleet?",
        },
        { label: "Last email sent", text: "Re: Fenwick + background job traces" },
        { label: "Profile", text: "https://linkedin.com/in/nils-berg-fake" },
      ],
      proof: "Retries inherit the parent span, so attempt N links back to attempts 1..N-1.",
      objective: "Agree on one Celery queue to trace first.",
      hypothesis: "Would tracing one queue have shown what happened on day one of the outage?",
      technique: "dos",
      opener:
        "Hi Nils, it's Mira from Tracepoint. You asked what setup looks like on a Celery fleet, so I thought a call might be quicker. Is now okay?",
      problem: "The outage took three days because nothing showed where the first failure started.",
      offer:
        "Add one import to a Celery worker and each task, with its retries, shows up as one trace.",
      questions: [
        "How many queues does the Celery fleet run today?",
        "Which queue would you want to see first if it broke tonight?",
        "Who else should see the setup before you try it?",
      ],
      objections: [
        {
          objection: "Send it in writing",
          answer: "Of course. I'll send the architecture notes after this call.",
          followUp: "Should I include anyone else?",
        },
        {
          objection: "We can't add a sidecar",
          answer: "There isn't one. Spans stream over OTLP from the worker itself.",
          followUp: "Does anything else limit what runs on the workers?",
        },
        {
          objection: "Worried about cost",
          answer: "Pricing is per job traced, not per host, so one queue stays small.",
          followUp: "Which queue has the most volume?",
        },
      ],
      close:
        "Let's pick one queue, and I'll send the setup notes for it so you can try it this week.",
      confirmation:
        "So I'll email the Celery setup notes today, for one queue. Did I get that right?",
      voicemail:
        "Hi Nils, Mira from Tracepoint, following up on your question about setup on a Celery fleet. It's one import per worker. I'll send the details by email.",
      gatekeeper: null,
    },
    call: {
      outcome: "interested",
      note: "Walked through the Celery setup. Wants to try it on one queue first; sending the architecture notes.",
      durationSec: 540,
      daysAgo: 2,
      hour: 18,
      minute: 30,
    },
  },
];
