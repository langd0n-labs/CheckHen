import { instructorLabel, primaryName } from '@/lib/name-label';
import type { NextApiRequest, NextApiResponse } from 'next';
import { ChatNameError, madeUpChatName, normalizeChatName } from './chat-name';
import { instructorChat, studentChat } from './chat-view';
import {
  answerCheck,
  closeCheck,
  DEFAULT_CHECK_MINUTES,
  MAX_CHECK_MINUTES,
  openCheck,
  startCheck,
  tally,
} from './checks';
import { courseConfig } from './cold-call';
import { isDemo } from './demo';
import { simulateCheckAnswers } from './demo-checks';
import { appendEvent, ConflictError, readState } from './event-store';
import { EventBudgetError } from './event-budget';
import type { EventKind } from './events';
import { examAgent, releaseExamNetwork } from './exam-control';
import { checkhenMode } from './mode';
import {
  bindDevice,
  PortalBindingError,
  revokeCurrentDevice,
  revokeDevice,
  revokeSessionDevices,
  revokeStudentDevices,
} from './portal-binding';
import type { DeviceBinding } from './portal-binding';
import { prisma } from './prisma';
import { isInstructor, requireScope } from './request-scope';
import { courseStaffIds, isCourseStaff } from './staff';
import { allowStudentWrite } from './write-limits';

const writes = new Set([
  'check-in',
  're-bind',
  'check-out',
  'toggle-vhr',
  'send-chat',
  'send-instructor-chat',
  'send-pace-signal',
  'ack-hand-raise',
  'rate-hand-raise',
  'reset-pace-signals',
  'end-class-early',
  'hide-chat',
  'unhide-chat',
  'mute-student',
  'set-chat-name',
  'reset-chat-name',
  'open-check',
  'close-check',
  'answer-check',
  'revoke-projection',
]);

export function participationHandler(action: string, adminOnly = false) {
  return async function handler(req: NextApiRequest, res: NextApiResponse) {
    try {
      return await participate(req, res);
    } catch (error) {
      if (!(error instanceof EventBudgetError)) throw error;
      return res.status(429).json({ message: error.message });
    }
  };

  async function participate(req: NextApiRequest, res: NextApiResponse) {
    if (req.method !== (writes.has(action) ? 'POST' : 'GET')) {
      return res.status(405).json({ message: 'Method Not Allowed' });
    }
    const context = await requireScope(req, res, adminOnly);
    if (!context) return;
    const { scope, user, selected } = context;
    if (action === 'send-chat') {
      const staff = await isCourseStaff(user.id, scope.courseId);
      const roster = context.deploymentInstructor && !staff
        ? await prisma.rosterEntry.findUnique({
            where: { courseId_userId: { courseId: scope.courseId, userId: user.id } },
          })
        : null;
      if (staff || (context.deploymentInstructor && !roster?.active)) {
        return res.status(403).json({
          message: 'Instructors cannot post anonymous messages in this course',
        });
      }
    }
    if (action === 'answer-check' && context.admin) {
      return res.status(403).json({ message: 'Only students can answer a check' });
    }
    if (!adminOnly && writes.has(action) && !allowStudentWrite(user.id, action)) {
      res.setHeader('Retry-After', '60');
      return res.status(429).json({ message: 'Too many requests. Wait a minute, then try again.' });
    }
    // Instructors have no general write limit; resets have their own, checked before
    // the session is read.
    if (action === 'reset-chat-name' && !allowStudentWrite(user.id, action)) {
      res.setHeader('Retry-After', '60');
      return res.status(429).json({ message: 'Too many resets. Wait a minute, then try again.' });
    }
    const state = await readState(prisma, scope);
    const active =
      !state.endedAt && selected.createdAt.getTime() + selected.duration * 60000 > Date.now();
    const checkIn = state.attendance.find((entry) => entry.userId === user.id);
    const ownHand = state.hands.find((entry) => entry.userId === user.id && !entry.isAcknowledged);
    const pace = state.pace.filter((entry) => entry.createdAt.getTime() >= Date.now() - 300000);
    const counts = {
      slowDown: pace.filter((entry) => entry.signalType === 'slow_down').length,
      readyToMove: pace.filter((entry) => entry.signalType === 'ready_to_move_on').length,
    };
    const append = (
      kind: EventKind,
      payload: Record<string, unknown> = {},
      userId: string | null = user.id
    ) => appendEvent(prisma, { ...scope, actorId: user.id, userId, kind, payload });
    const json = (value: unknown) => res.status(200).json({ message: JSON.stringify(value) });
    // A candidate only: the store picks the name under the session lock, preferring
    // the student's name in this session and their chosen name in this course.
    const checkInName = async () =>
      checkIn?.anonymousName ?? madeUpChatName(state.attendance.map((entry) => entry.anonymousName));
    if (writes.has(action) && !active && action !== 'check-out')
      return res.status(400).json({ message: 'No active class' });
    if (
      !adminOnly &&
      writes.has(action) &&
      !['check-in', 'check-out', 're-bind'].includes(action) &&
      !checkIn?.isPresent
    ) {
      return res.status(400).json({ message: 'Not currently checked in to this class' });
    }
    if (checkhenMode() === 'hosted' && ['check-in', 're-bind', 'check-out'].includes(action)) {
      // Hosted mode has no access point: joining is self-reported attendance, which the
      // instructor's roll call confirms or corrects.
      if (action === 'check-in' && !checkIn?.isPresent) {
        const anonymousName = await checkInName();
        await append('CHECK_IN', { anonymousName, selfReported: true });
      }
      if (action === 'check-out' && checkIn?.isPresent) await append('CHECK_OUT');
      return res.json({ message: action === 'check-out' ? 'Checked out' : 'Checked in' });
    }
    if (action === 'check-in' || action === 're-bind') {
      if (action === 're-bind' && !checkIn?.isPresent) {
        return res.status(409).json({ message: 'No current check-in; no uplink' });
      }
      let binding: DeviceBinding | null = null;
      try {
        binding = await bindDevice(req, scope, user);
        if (!checkIn?.isPresent) {
          const anonymousName = await checkInName();
          await append('CHECK_IN', {
            anonymousName,
            ...(binding ? { deviceIp: binding.ip, deviceMac: binding.mac } : {}),
          });
        } else if (binding) {
          const bound = binding;
          if (
            !checkIn.devices?.some((device) => device.ip === bound.ip && device.mac === bound.mac)
          ) {
            await append('DEVICE_BOUND', { deviceIp: bound.ip, deviceMac: bound.mac });
          }
        }
      } catch (error) {
        const bound = binding;
        if (
          bound &&
          !checkIn?.devices?.some((device) => device.ip === bound.ip && device.mac === bound.mac)
        ) {
          try {
            await revokeDevice(binding, scope, user);
          } catch {
            /* Preserve the append failure. */
          }
        }
        if (error instanceof PortalBindingError)
          return res.status(error.status).json({ message: error.message });
        throw error;
      }
      return res.json({ message: 'Checked in' });
    }
    if (action === 'check-out') {
      const currentIp = req.headers['x-real-ip'];
      const primaryMac = checkIn?.devices?.find((device) => device.ip === checkIn.deviceIp)?.mac;
      const currentMac = checkIn?.devices?.find((device) => device.ip === currentIp)?.mac;
      const secondary = !!(
        checkIn?.devices?.length &&
        currentMac &&
        primaryMac &&
        currentMac !== primaryMac
      );
      try {
        if (secondary) await revokeCurrentDevice(req, scope, user);
        else await revokeStudentDevices(scope, user);
      } catch (error) {
        if (error instanceof PortalBindingError)
          return res.status(error.status).json({ message: error.message });
        throw error;
      }
      if (secondary && typeof currentIp === 'string')
        await append('DEVICE_UNBOUND', { deviceIp: currentIp });
      if (!secondary && checkIn?.isPresent) await append('CHECK_OUT');
      return res.json({ message: 'Checked out' });
    }
    if (action === 'toggle-vhr') {
      await append(
        ownHand ? 'HAND_LOWERED' : 'HAND_RAISED',
        ownHand ? { handRaiseId: ownHand.id } : {}
      );
      return res.json({ message: 'Hand updated', status: !ownHand, classId: scope.classId });
    }
    if (action === 'send-pace-signal') {
      const signalType = req.body?.signalType;
      if (!['slow_down', 'ready_to_move_on'].includes(signalType))
        return res.status(400).json({ message: 'Invalid signal type' });
      // The counts keep each student's latest signal for five minutes. A repeat of the
      // current signal only extends that, so it is written at most once a minute.
      const current = pace.find((entry) => entry.userId === user.id);
      if (
        !current ||
        current.signalType !== signalType ||
        Date.now() - current.createdAt.getTime() >= 60_000
      ) {
        await append('PACE_SIGNAL', { signalType });
      }
      return res.json({ message: 'Pace signal recorded', signalType });
    }
    if (action === 'open-check' || action === 'close-check' || action === 'answer-check') {
      try {
        if (action === 'open-check') {
          const { label, minutes } = req.body ?? {};
          if (label !== undefined && (typeof label !== 'string' || label.length > 100))
            return res.status(400).json({ message: 'Use a label of 100 characters or fewer' });
          if (
            minutes !== null &&
            minutes !== undefined &&
            !(Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_CHECK_MINUTES)
          )
            return res.status(400).json({
              message: `Choose a timer of 1 to ${MAX_CHECK_MINUTES} minutes, or no timer`,
            });
          const event = await startCheck(prisma, scope, user.id, {
            label,
            minutes: minutes === undefined ? DEFAULT_CHECK_MINUTES : minutes,
          });
          // Demo mode: the simulated students answer, so a visitor sees the tally fill.
          if (isDemo()) simulateCheckAnswers(prisma, scope, String(event.payload.checkId));
          return res.json({ message: 'Check opened', checkId: event.payload.checkId });
        }
        const checkId = req.body?.checkId;
        if (typeof checkId !== 'string' || !checkId)
          return res.status(400).json({ message: 'Missing check' });
        if (action === 'close-check') {
          await closeCheck(prisma, scope, user.id, checkId);
          return res.json({ message: 'Check closed' });
        }
        const choice = req.body?.choice;
        if (typeof choice !== 'string') return res.status(400).json({ message: 'Missing answer' });
        await answerCheck(prisma, scope, user.id, checkId, choice);
        return res.json({ message: 'Answer recorded', choice });
      } catch (error) {
        if (error instanceof ConflictError) return res.status(409).json({ message: error.message });
        throw error;
      }
    }
    if (action === 'fetch-check') {
      const now = new Date();
      const current = openCheck(state.checks, now);
      if (!adminOnly) {
        // Students see only the open check and their own answer, never the tally.
        return res.json({
          now,
          check: current &&
            active &&
            checkIn?.isPresent && {
              checkId: current.checkId,
              label: current.label,
              choices: current.choices,
              closesAt: current.closesAt,
              answer: current.answers.find((entry) => entry.userId === user.id)?.choice ?? null,
            },
        });
      }
      // The instructor sees the open check, or the latest one once it has closed.
      const check = current ?? state.checks.at(-1) ?? null;
      const course = await prisma.course.findUnique({ where: { id: scope.courseId } });
      const threshold = courseConfig(course?.config).config.check_threshold;
      if (!check) return res.json({ now, threshold, check: null });
      const students = await prisma.user.findMany({
        where: {
          id: {
            in: [...check.present, ...check.answers.map((entry) => entry.userId)],
          },
        },
      });
      const staff = await courseStaffIds(scope.courseId);
      const studentIds = new Set(
        students.filter((student) => !isInstructor(student.email) && !staff.has(student.id))
          .map((student) => student.id)
      );
      // As in the course record: students in the room when it opened, plus any who
      // answered after arriving. Leaving during the check does not shrink it.
      const present = new Set(
        [...check.present, ...check.answers.map((entry) => entry.userId)].filter((id) =>
          studentIds.has(id)
        )
      ).size;
      return res.json({
        now,
        threshold,
        check: {
          checkId: check.checkId,
          label: check.label,
          choices: check.choices,
          openedAt: check.openedAt,
          closesAt: check.closesAt,
          closedAt: check.closedAt,
          open: check === current,
          present,
          answered: check.answers.length,
          counts: tally(check),
          answers: check.answers.map((entry) => {
            const student = students.find((candidate) => candidate.id === entry.userId);
            return {
              userId: entry.userId,
              name: student ? instructorLabel(student) : 'Student',
              choice: entry.choice,
            };
          }),
          // How many checks this session has had, for the instructor's numbering.
          number: state.checks.indexOf(check) + 1,
        },
      });
    }
    if (action === 'send-chat' || action === 'send-instructor-chat') {
      if (action === 'send-chat' && state.mutedUsers?.includes(user.id))
        return res.status(403).json({ message: 'Muted for this class' });
      const message = req.body?.message;
      if (typeof message !== 'string' || !message.trim() || message.length > 1000) {
        return res.status(400).json({ message: 'Invalid message' });
      }
      const event = await append('CHAT_MESSAGE', {
        message,
        anonymousName: action === 'send-instructor-chat' ? 'Instructor' : checkIn!.anonymousName,
        ...(action === 'send-instructor-chat' ? { fromInstructor: true } : {}),
      }, action === 'send-instructor-chat' ? null : user.id);
      return json({
        id: event.id,
        createdAt: event.createdAt,
        message,
        anonymousName: action === 'send-instructor-chat' ? 'Instructor' : checkIn!.anonymousName,
        ...(action === 'send-instructor-chat' ? { fromInstructor: true } : {}),
      });
    }
    if (action === 'hide-chat') {
      const target = state.messages.find((message) => message.id === req.body?.messageId);
      if (!target) return res.status(404).json({ message: 'Message not found' });
      await appendEvent(prisma, {
        ...scope,
        actorId: user.id,
        userId: target.userId,
        kind: 'CHAT_HIDDEN',
        payload: { messageId: target.id },
        supersedesId: target.id,
      });
      return res.json({ message: 'Message hidden' });
    }
    if (action === 'unhide-chat') {
      const target = state.instructorMessages.find(
        (message) => message.id === req.body?.messageId && message.hidden
      );
      if (!target?.hideEventId)
        return res.status(404).json({ message: 'Hidden message not found' });
      await appendEvent(prisma, {
        ...scope,
        actorId: user.id,
        userId: target.userId,
        kind: 'UNDO',
        payload: {},
        supersedesId: target.hideEventId,
      });
      return res.json({ message: 'Message restored' });
    }
    if (action === 'set-chat-name' || action === 'reset-chat-name') {
      const targetId = action === 'set-chat-name' ? user.id : req.body?.userId;
      if (
        typeof targetId !== 'string' ||
        (!state.chatNames?.[targetId] && !state.attendance.some((entry) => entry.userId === targetId))
      ) {
        return res.status(404).json({ message: 'Student not found in this class' });
      }
      try {
        const payload =
          action === 'set-chat-name'
            ? { anonymousName: normalizeChatName(req.body?.name) }
            : { reset: true };
        const event = await append('CHAT_NAME_CHANGED', payload, targetId);
        return res.json({ anonymousName: event.payload.anonymousName });
      } catch (error) {
        if (error instanceof ChatNameError)
          return res.status(409).json({ message: error.message });
        throw error;
      }
    }
    if (action === 'mute-student') {
      const targetId = req.body?.userId;
      if (
        typeof targetId !== 'string' ||
        !state.attendance.some((entry) => entry.userId === targetId)
      ) {
        return res.status(404).json({ message: 'Student not found in this class' });
      }
      if (!state.mutedUsers?.includes(targetId)) await append('STUDENT_MUTED', {}, targetId);
      return res.json({ message: 'Student muted' });
    }
    if (action === 'revoke-projection') {
      await append('PROJECTION_REVOKED', {}, null);
      return res.json({ message: 'Projection links revoked' });
    }
    if (action === 'reset-pace-signals') {
      await append('PACE_RESET', {}, null);
      return res.json({ message: 'Pace signals reset' });
    }
    if (action === 'end-class-early') {
      try {
        await revokeSessionDevices(scope);
        await releaseExamNetwork(scope);
      } catch (error) {
        if (error instanceof PortalBindingError)
          return res.status(error.status).json({ message: error.message });
        throw error;
      }
      if (state.exam?.active) await append('EXAM_ENDED', { examId: state.exam.id }, null);
      const event = await append('SESSION_ENDED', {}, null);
      return json({ ...selected, endedAt: event.createdAt });
    }
    if (action === 'ack-hand-raise' || action === 'rate-hand-raise') {
      const target = await prisma.user.findUnique({
        where: { email: String(req.body?.email || '') },
      });
      const hand = state.hands.find(
        (entry) =>
          entry.userId === target?.id &&
          (action === 'ack-hand-raise'
            ? !entry.isAcknowledged
            : entry.isAcknowledged && !entry.isRated)
      );
      if (!hand) return res.status(404).json({ message: 'No hand raise request found' });
      if (action === 'rate-hand-raise' && typeof req.body?.good !== 'boolean')
        return res.status(400).json({ message: 'Invalid rating' });
      await append(
        action === 'ack-hand-raise' ? 'HAND_ACKNOWLEDGED' : 'HAND_RATED',
        {
          handRaiseId: hand.id,
          ...(action === 'rate-hand-raise' ? { hasValue: req.body.good } : {}),
        },
        hand.userId
      );
      return res.json({ message: 'Hand raise updated' });
    }
    if (action === 'fetch-check-in') {
      return active && checkIn?.isPresent
        ? json(checkIn)
        : res.status(404).json({ message: 'No check-in found' });
    }
    if (action === 'fetch-hand-raise' && !adminOnly) {
      return ownHand ? json(ownHand) : res.status(404).json({ message: 'No hand raise found' });
    }
    if (action === 'get-anonymous-name') {
      const named = state.chatNames?.[user.id];
      // nameChange lets the page tell a new reset by the instructor from one it has seen.
      return checkIn
        ? res.json({
            anonymousName: checkIn.anonymousName,
            nameChange: named?.changeId ? { id: named.changeId, reset: named.reset } : null,
            revision: state.revision,
          })
        : res.status(404).json({ message: 'Not checked in' });
    }
    // How many students want a slower pace is for the instructor only.
    if (action === 'fetch-pace-signals')
      return context.admin
        ? res.json({ message: 'Pace signals fetched', ...counts })
        : res.status(403).json({ message: 'Instructor access required' });
    if (action === 'startup') {
      return res.json({
        isCheckedIn: active && !!checkIn?.isPresent,
        classId: selected.id,
        className: selected.name,
        classColor: selected.color,
        anonymousName: checkIn?.anonymousName ?? null,
        nameChangeId: state.chatNames?.[user.id]?.changeId ?? null,
        revision: state.revision,
        handRaised: !!ownHand,
        messages: checkIn ? studentChat(state.messages.slice(-100), user.id) : [],
      });
    }
    if (!adminOnly && !checkIn) return res.status(403).json({ message: 'Not checked in' });
    if (action === 'exam-status') {
      const exam = state.exam?.active ? state.exam : null;
      const own = state.examFails.filter(
        (entry) => entry.userId === user.id && entry.examId === exam?.id
      );
      // An open fail outranks an excused earlier drop.
      return res.json({ exam, fail: own.find((entry) => !entry.excused) ?? own.at(-1) ?? null });
    }
    if (action === 'fetch-all-chat' || action === 'fetch-last-chat') {
      const source = adminOnly ? (state.instructorMessages ?? state.messages) : state.messages;
      const messages = source.slice(
        action === 'fetch-last-chat' ? -1 : adminOnly ? -source.length : -25
      );
      if (!adminOnly) return json(studentChat(messages, user.id));
      const users = await prisma.user.findMany({
        where: { id: { in: messages.flatMap((m) => m.userId ? [m.userId] : []) } },
      });
      return json(instructorChat(messages, users));
    }
    // Food allergies are no longer shown; the column keeps only values stored before.
    const users = await prisma.user.findMany({
      where: { id: { in: [...state.attendance, ...state.hands].map((entry) => entry.userId) } },
      omit: { foodAllergies: true },
    });
    if (action === 'fetch-check-ins') {
      const staff = await courseStaffIds(scope.courseId);
      return json(
        state.attendance
          .filter((entry) => entry.isPresent)
          .flatMap((entry) => {
            const student = users.find((candidate) => candidate.id === entry.userId);
            if (!student || isInstructor(student.email) || staff.has(student.id)) return [];
            return [
              {
                ...entry,
                joinTime: entry.createdAt,
                email: student.email,
                name: primaryName(student),
                nickname: student.displayName,
                handRaiseCount: state.hands.filter((hand) => hand.userId === student.id).length,
                user: student,
              },
            ];
          })
      );
    }
    if (action === 'fetch-hand-raise') {
      return json(
        state.hands
          .filter((entry) => !entry.isRated)
          .map((entry) => {
            const student = users.find((candidate) => candidate.id === entry.userId);
            return {
              id: entry.id,
              email: student?.email,
              name: student ? primaryName(student) : entry.userId,
              nickname: student?.displayName ?? null,
              profilePicture: student?.profilePicture ?? null,
              isAck: entry.isAcknowledged,
              isAcknowledged: entry.isAcknowledged,
              handRaiseCount: state.hands.filter((hand) => hand.userId === entry.userId).length,
            };
          })
      );
    }
    return res.status(404).json({ message: 'Unknown action' });
  }
}
