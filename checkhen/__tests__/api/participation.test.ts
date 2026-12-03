import sendInstructorChat from '@/pages/api/admin/send-chat';
import { EventBudgetError } from '@/lib/event-budget';
import { courseStaffIds, isCourseStaff } from '@/lib/staff';
import { resetWriteLimits } from '@/lib/write-limits';
import answerCheckRoute from '@/pages/api/student/answer-check';
import fetchCheckRoute from '@/pages/api/admin/fetch-check';
beforeEach(() => { process.env.NEXTAUTH_URL = 'https://checkhen.test'; });
import { createMocks } from 'node-mocks-http';
import { generateUniqueAnonymousName } from '@/lib/anonymousNames';
import { appendEvent, readState } from '@/lib/event-store';
import { releaseExamNetwork } from '@/lib/exam-control';
import {
  bindDevice,
  revokeCurrentDevice,
  revokeDevice,
  revokeSessionDevices,
  revokeStudentDevices,
} from '@/lib/portal-binding';
import { prisma } from '@/lib/prisma';
import { isInstructor, requireScope } from '@/lib/request-scope';
import acknowledge from '@/pages/api/admin/ack-hand-raise';
import endClass from '@/pages/api/admin/end-class-early';
import fetchCheckIns from '@/pages/api/admin/fetch-check-ins';
import hideChat from '@/pages/api/admin/hide-chat';
import muteStudent from '@/pages/api/admin/mute-student';
import revokeProjection from '@/pages/api/admin/revoke-projection';
import checkIn from '@/pages/api/student/check-in';
import checkOut from '@/pages/api/student/check-out';
import examStatus from '@/pages/api/student/exam-status';
import fetchAllChat from '@/pages/api/student/fetch-all-chat';
import fetchLastChat from '@/pages/api/student/fetch-last-chat';
import reBind from '@/pages/api/student/re-bind';
import sendChat from '@/pages/api/student/send-chat';
import paceSignal from '@/pages/api/student/send-pace-signal';
import fetchPace from '@/pages/api/student/fetch-pace-signals';
import startup from '@/pages/api/student/startup';

jest.mock('@/lib/request-scope', () => ({ requireScope: jest.fn(), isInstructor: jest.fn() }));
jest.mock('@/lib/event-store', () => ({
  appendEvent: jest.fn(), readState: jest.fn(),
  ConflictError: jest.requireActual('@/lib/event-store').ConflictError,
}));
jest.mock('@/lib/prisma', () => ({
  prisma: {
    course: { findUnique: jest.fn().mockResolvedValue(null) },
    user: { findUnique: jest.fn(), findMany: jest.fn() },
    // No chat name chosen earlier in the course.
    participationEvent: { findFirst: jest.fn().mockResolvedValue(null) },
  },
}));
jest.mock('@/lib/anonymousNames', () => ({ generateUniqueAnonymousName: jest.fn() }));
jest.mock('@/lib/portal-binding', () => ({
  PortalBindingError: class PortalBindingError extends Error {
    status = 503;
  },
  bindDevice: jest.fn().mockResolvedValue(null),
  revokeDevice: jest.fn(),
  revokeCurrentDevice: jest.fn(),
  revokeStudentDevices: jest.fn(),
  revokeSessionDevices: jest.fn(),
}));
jest.mock('@/lib/exam-control', () => ({ examAgent: jest.fn(), releaseExamNetwork: jest.fn() }));
jest.mock('@/lib/staff', () => ({ courseStaffIds: jest.fn().mockResolvedValue(new Set()), isCourseStaff: jest.fn().mockResolvedValue(false) }));

const user = { id: 'student', email: 'student@bu.edu' };
const selected = {
  id: 'session-a',
  courseId: 'course-a',
  name: 'Class A',
  createdAt: new Date(),
  duration: 60,
};
const scope = { courseId: selected.courseId, classId: selected.id };
const empty = () => ({ attendance: [], hands: [], pace: [], messages: [], endedAt: null });
const checkedIn = () => ({
  ...empty(),
  attendance: [
    {
      id: 'checkin-1',
      userId: user.id,
      classId: selected.id,
      anonymousName: 'Swift Panda',
      createdAt: new Date(),
      checkOutTime: null,
      isPresent: true,
    },
  ],
});
const invoke = async (
  handler: typeof checkIn,
  method: 'GET' | 'POST',
  body: Record<string, unknown> = {}
) => {
  const { req, res } = createMocks({ headers: { origin: 'https://checkhen.test', 'content-type': 'application/json' }, method, body, query: scope });
  await handler(req as any, res as any);
  return res;
};
beforeEach(() => {
  jest.clearAllMocks();
  resetWriteLimits();
  (bindDevice as jest.Mock).mockResolvedValue(null);
  (revokeDevice as jest.Mock).mockResolvedValue(undefined);
  (requireScope as jest.Mock).mockResolvedValue({ scope, user, selected, admin: false });
  (readState as jest.Mock).mockResolvedValue(empty());
  (appendEvent as jest.Mock).mockResolvedValue({ id: 'event-1', createdAt: new Date() });
  (generateUniqueAnonymousName as jest.Mock).mockReturnValue('Calm Otter');
  (prisma.user.findUnique as jest.Mock).mockResolvedValue(user);
  (prisma.user.findMany as jest.Mock).mockResolvedValue([user]);
  (isInstructor as jest.Mock).mockReturnValue(false);
});

describe('event-backed check-in', () => {
  it('rejects a non-POST request', async () =>
    expect((await invoke(checkIn, 'GET'))._getStatusCode()).toBe(405));
  it('rejects a missing or invalid scope', async () => {
    (requireScope as jest.Mock).mockImplementation(async (_req, res) => {
      res.status(404).json({ message: 'Not found' });
      return null;
    });
    expect((await invoke(checkIn, 'POST'))._getStatusCode()).toBe(404);
    expect(appendEvent).not.toHaveBeenCalled();
  });
  it('rejects an ended session', async () => {
    (readState as jest.Mock).mockResolvedValue({ ...empty(), endedAt: new Date() });
    expect((await invoke(checkIn, 'POST'))._getStatusCode()).toBe(400);
  });
  it('adds a check-in fact with an unused anonymous name', async () => {
    (readState as jest.Mock).mockResolvedValue(checkedIn());
    const otherUser = { ...user, id: 'other' };
    (requireScope as jest.Mock).mockResolvedValue({ scope, user: otherUser, selected });
    expect((await invoke(checkIn, 'POST'))._getStatusCode()).toBe(200);
    expect(generateUniqueAnonymousName).toHaveBeenCalledWith(['Swift Panda']);
    expect(appendEvent).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        ...scope,
        userId: 'other',
        kind: 'CHECK_IN',
        payload: { anonymousName: 'Calm Otter' },
      })
    );
  });
  describe('in hosted mode', () => {
    beforeEach(() => {
      process.env.CHECKHEN_MODE = 'hosted';
    });
    afterEach(() => {
      delete process.env.CHECKHEN_MODE;
    });
    it('records a self-reported check-in without binding a device', async () => {
      expect((await invoke(checkIn, 'POST'))._getStatusCode()).toBe(200);
      expect(bindDevice).not.toHaveBeenCalled();
      expect(appendEvent).toHaveBeenCalledWith(
        prisma,
        expect.objectContaining({
          kind: 'CHECK_IN',
          payload: { anonymousName: 'Calm Otter', selfReported: true },
        })
      );
    });
    it('checks out without the network agent', async () => {
      (readState as jest.Mock).mockResolvedValue(checkedIn());
      expect((await invoke(checkOut, 'POST'))._getStatusCode()).toBe(200);
      expect(revokeStudentDevices).not.toHaveBeenCalled();
      expect(appendEvent).toHaveBeenCalledWith(
        prisma,
        expect.objectContaining({ kind: 'CHECK_OUT' })
      );
    });
  });
  it('does not duplicate an active check-in', async () => {
    (readState as jest.Mock).mockResolvedValue(checkedIn());
    expect((await invoke(checkIn, 'POST'))._getStatusCode()).toBe(200);
    expect(appendEvent).not.toHaveBeenCalled();
  });
  it('keeps an existing binding when check-in is repeated', async () => {
    (readState as jest.Mock).mockResolvedValue({
      ...checkedIn(),
      attendance: [
        {
          ...checkedIn().attendance[0],
          devices: [{ ip: '172.16.77.20', mac: '02:00:00:00:00:20' }],
        },
      ],
    });
    (bindDevice as jest.Mock).mockResolvedValue({ ip: '172.16.77.20', mac: '02:00:00:00:00:20' });
    expect((await invoke(checkIn, 'POST'))._getStatusCode()).toBe(200);
    expect(appendEvent).not.toHaveBeenCalled();
    expect(revokeDevice).not.toHaveBeenCalled();
  });
  it('preserves an append failure when cleanup of a new binding also fails', async () => {
    (readState as jest.Mock).mockResolvedValue({
      ...checkedIn(),
      attendance: [
        {
          ...checkedIn().attendance[0],
          devices: [{ ip: '172.16.77.20', mac: '02:00:00:00:00:20' }],
        },
      ],
    });
    (bindDevice as jest.Mock).mockResolvedValue({ ip: '172.16.77.21', mac: '02:00:00:00:00:21' });
    const original = new Error('append failed');
    (appendEvent as jest.Mock).mockRejectedValue(original);
    (revokeDevice as jest.Mock).mockRejectedValue(new Error('cleanup failed'));
    await expect(invoke(checkIn, 'POST')).rejects.toBe(original);
    expect(revokeDevice).toHaveBeenCalledWith(
      { ip: '172.16.77.21', mac: '02:00:00:00:00:21' },
      scope,
      user
    );
  });
  it('records a new check-in after checkout and retains the name', async () => {
    const state = checkedIn();
    state.attendance[0].isPresent = false;
    (readState as jest.Mock).mockResolvedValue(state);
    await invoke(checkIn, 'POST');
    expect(appendEvent).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({ kind: 'CHECK_IN', payload: { anonymousName: 'Swift Panda' } })
    );
  });
  it('does not re-check-in or bind a checked-out student during heartbeat', async () => {
    const state = checkedIn();
    state.attendance[0].isPresent = false;
    (readState as jest.Mock).mockResolvedValue(state);
    expect((await invoke(reBind, 'POST'))._getStatusCode()).toBe(409);
    expect(bindDevice).not.toHaveBeenCalled();
    expect(appendEvent).not.toHaveBeenCalled();
  });
  it('refreshes a present student binding without a new check-in', async () => {
    (readState as jest.Mock).mockResolvedValue(checkedIn());
    expect((await invoke(reBind, 'POST'))._getStatusCode()).toBe(200);
    expect(bindDevice).toHaveBeenCalledTimes(1);
    expect(appendEvent).not.toHaveBeenCalled();
  });
  it('revokes all student devices before checkout', async () => {
    (readState as jest.Mock).mockResolvedValue(checkedIn());
    expect((await invoke(checkOut, 'POST'))._getStatusCode()).toBe(200);
    expect(revokeStudentDevices).toHaveBeenCalledWith(scope, user);
    expect(appendEvent).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({ kind: 'CHECK_OUT' })
    );
  });
  it('leaves attendance present when a second device checks out', async () => {
    (readState as jest.Mock).mockResolvedValue({
      ...checkedIn(),
      attendance: [
        {
          ...checkedIn().attendance[0],
          deviceIp: '172.16.77.20',
          devices: [
            { ip: '172.16.77.20', mac: '02:00:00:00:00:20' },
            { ip: '172.16.77.21', mac: '02:00:00:00:00:21' },
          ],
        },
      ],
    });
    const { req, res } = createMocks({
      method: 'POST',
      query: scope,
      headers: { origin: 'https://checkhen.test', 'content-type': 'application/json', 'x-real-ip': '172.16.77.21' },
    });
    await checkOut(req as any, res as any);
    expect(res._getStatusCode()).toBe(200);
    expect(revokeCurrentDevice).toHaveBeenCalledWith(req, scope, user);
    expect(revokeStudentDevices).not.toHaveBeenCalled();
    expect(appendEvent).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        kind: 'DEVICE_UNBOUND',
        payload: { deviceIp: '172.16.77.21' },
      })
    );
  });
  it('revokes session devices before ending class', async () => {
    expect((await invoke(endClass, 'POST'))._getStatusCode()).toBe(200);
    expect(revokeSessionDevices).toHaveBeenCalledWith(scope);
    // Released even with no exam in the log: a failed start may have left one on the agent.
    expect(releaseExamNetwork).toHaveBeenCalledWith(scope);
    expect(appendEvent).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({ kind: 'SESSION_ENDED' })
    );
  });
  it('ends active exam mode before ending class', async () => {
    (readState as jest.Mock).mockResolvedValue({ ...empty(), exam: { id: 'exam', active: true } });
    expect((await invoke(endClass, 'POST'))._getStatusCode()).toBe(200);
    expect(releaseExamNetwork).toHaveBeenCalledWith(scope);
    expect(appendEvent).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({ kind: 'EXAM_ENDED' })
    );
  });
});

it('shows only the checked-in student’s exam fail', async () => {
  (readState as jest.Mock).mockResolvedValue({
    ...checkedIn(),
    exam: { id: 'exam', active: true, domains: ['exam.example.edu'] },
    examFails: [
      { id: 'own', userId: user.id, examId: 'exam', excused: false },
      { id: 'other', userId: 'other', examId: 'exam', excused: true },
    ],
  });
  const res = await invoke(examStatus, 'GET');
  expect(res._getStatusCode()).toBe(200);
  expect(res._getJSONData().fail).toMatchObject({ id: 'own' });
  expect(JSON.stringify(res._getJSONData())).not.toContain('other');
});

describe('event-backed chat and pace', () => {
  it.each([false, true])('refuses course staff before check-in (deployment instructor: %s)', async (deploymentInstructor) => {
    (requireScope as jest.Mock).mockResolvedValue({ scope, user, selected, admin: true, deploymentInstructor });
    (isCourseStaff as jest.Mock).mockResolvedValueOnce(true);
    const res = await invoke(sendChat, 'POST', { message: 'Question' });
    expect(res._getStatusCode()).toBe(403);
    expect(res._getJSONData().message).toBe('Instructors cannot post anonymous messages in this course');
    expect(appendEvent).not.toHaveBeenCalled();
  });
  it('still permits course staff to check in', async () => {
    (requireScope as jest.Mock).mockResolvedValue({ scope, user, selected, admin: true });
    expect((await invoke(checkIn, 'POST'))._getStatusCode()).toBe(200);
    expect(appendEvent).toHaveBeenCalledWith(prisma, expect.objectContaining({ kind: 'CHECK_IN' }));
    expect(isCourseStaff).not.toHaveBeenCalled();
  });
  it('writes a hide event that supersedes the message', async () => {
    (readState as jest.Mock).mockResolvedValue({
      ...checkedIn(),
      messages: [
        {
          id: 'message-1',
          userId: user.id,
          classId: scope.classId,
          message: 'Question?',
          anonymousName: 'Swift Panda',
          createdAt: new Date(),
        },
      ],
    });
    expect((await invoke(hideChat, 'POST', { messageId: 'message-1' }))._getStatusCode()).toBe(200);
    expect(appendEvent).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        kind: 'CHAT_HIDDEN',
        userId: user.id,
        supersedesId: 'message-1',
        payload: { messageId: 'message-1' },
      })
    );
  });
  it('mutes a student for the session and refuses later chat', async () => {
    (readState as jest.Mock).mockResolvedValue(checkedIn());
    expect((await invoke(muteStudent, 'POST', { userId: user.id }))._getStatusCode()).toBe(200);
    expect(appendEvent).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({ kind: 'STUDENT_MUTED', userId: user.id })
    );
    (readState as jest.Mock).mockResolvedValue({ ...checkedIn(), mutedUsers: [user.id] });
    expect((await invoke(sendChat, 'POST', { message: 'Question?' }))._getStatusCode()).toBe(403);
  });
  it('records a revocation of the projection links for the whole session', async () => {
    (readState as jest.Mock).mockResolvedValue(checkedIn());
    expect((await invoke(revokeProjection, 'POST', {}))._getStatusCode()).toBe(200);
    expect(appendEvent).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({ kind: 'PROJECTION_REVOKED', userId: null })
    );
  });
  it('does not expose stable user IDs in student chat responses', async () => {
    const message = {
      id: 'message-1',
      userId: 'student',
      classId: scope.classId,
      message: 'Hello',
      anonymousName: 'Swift Panda',
      createdAt: new Date(),
    };
    (readState as jest.Mock).mockResolvedValue({ ...checkedIn(), messages: [message] });
    for (const route of [startup, fetchAllChat, fetchLastChat]) {
      const res = await invoke(route as typeof checkIn, 'GET');
      const payload = res._getJSONData();
      const messages = route === startup ? payload.messages : JSON.parse(payload.message);
      expect(messages[0]).not.toHaveProperty('userId');
      expect(messages[0]).toMatchObject({ message: 'Hello', anonymousName: 'Swift Panda' });
    }
  });
  it.each(['', '   ', 'x'.repeat(1001)])('rejects an invalid chat body', async (message) => {
    (readState as jest.Mock).mockResolvedValue(checkedIn());
    expect((await invoke(sendChat, 'POST', { message }))._getStatusCode()).toBe(400);
    expect(appendEvent).not.toHaveBeenCalled();
  });
  it('requires a current check-in before chat', async () => {
    expect((await invoke(sendChat, 'POST', { message: 'Question' }))._getStatusCode()).toBe(400);
  });
  it('writes a chat fact with the anonymous name', async () => {
    (readState as jest.Mock).mockResolvedValue(checkedIn());
    expect((await invoke(sendChat, 'POST', { message: 'Question' }))._getStatusCode()).toBe(200);
    expect(appendEvent).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        ...scope,
        kind: 'CHAT_MESSAGE',
        payload: { message: 'Question', anonymousName: 'Swift Panda' },
      })
    );
  });
  it('accepts a 1000-character chat body', async () => {
    (readState as jest.Mock).mockResolvedValue(checkedIn());
    expect((await invoke(sendChat, 'POST', { message: 'x'.repeat(1000) }))._getStatusCode()).toBe(
      200
    );
  });
  it.each(['invalid', '', undefined])('rejects an invalid pace signal', async (signalType) => {
    (readState as jest.Mock).mockResolvedValue(checkedIn());
    expect((await invoke(paceSignal, 'POST', { signalType }))._getStatusCode()).toBe(400);
  });
  it('adds a pace event without deleting a prior signal', async () => {
    (readState as jest.Mock).mockResolvedValue(checkedIn());
    expect((await invoke(paceSignal, 'POST', { signalType: 'slow_down' }))._getStatusCode()).toBe(
      200
    );
    expect(appendEvent).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({ kind: 'PACE_SIGNAL', payload: { signalType: 'slow_down' } })
    );
  });
});

describe('instructor actions', () => {
  it('scopes hand acknowledgement to the selected session', async () => {
    (readState as jest.Mock).mockResolvedValue({
      ...empty(),
      hands: [{ id: 'hand-1', userId: 'target', isAcknowledged: false }],
    });
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: 'target',
      email: 'target@bu.edu',
    });
    expect((await invoke(acknowledge, 'POST', { email: 'target@bu.edu' }))._getStatusCode()).toBe(
      200
    );
    expect(requireScope).toHaveBeenCalledWith(expect.anything(), expect.anything(), true);
    expect(appendEvent).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        ...scope,
        kind: 'HAND_ACKNOWLEDGED',
        userId: 'target',
        payload: { handRaiseId: 'hand-1' },
      })
    );
  });
  it('returns 404 when the selected session has no matching hand', async () => {
    expect((await invoke(acknowledge, 'POST', { email: 'target@bu.edu' }))._getStatusCode()).toBe(
      404
    );
  });
  it('derives instructor attendance and hand count from selected event state', async () => {
    (readState as jest.Mock).mockResolvedValue({
      ...checkedIn(),
      hands: [
        { id: 'hand-1', userId: user.id },
        { id: 'hand-2', userId: user.id },
      ],
    });
    const res = await invoke(fetchCheckIns, 'GET');
    expect(res._getStatusCode()).toBe(200);
    expect(JSON.parse(res._getJSONData().message)[0]).toMatchObject({
      anonymousName: 'Swift Panda',
      handRaiseCount: 2,
    });
    expect(readState).toHaveBeenCalledWith(prisma, scope);
  });
  it('excludes instructor records from attendance display', async () => {
    (readState as jest.Mock).mockResolvedValue(checkedIn());
    (isInstructor as jest.Mock).mockReturnValue(true);
    expect(JSON.parse((await invoke(fetchCheckIns, 'GET'))._getJSONData().message)).toEqual([]);
  });
});

describe('pace totals', () => {
  it('go to the instructor only', async () => {
    (readState as jest.Mock).mockResolvedValue(checkedIn());
    const student = await invoke(fetchPace, 'GET');
    expect(student._getStatusCode()).toBe(403);
    (requireScope as jest.Mock).mockResolvedValue({ scope, user, selected, admin: true });
    const instructor = await invoke(fetchPace, 'GET');
    expect(instructor._getStatusCode()).toBe(200);
    expect(instructor._getJSONData()).toMatchObject({ slowDown: 0, readyToMove: 0 });
  });
  it('are not in the student start-up data', async () => {
    (readState as jest.Mock).mockResolvedValue(checkedIn());
    const res = await invoke(startup, 'GET');
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).not.toHaveProperty('paceSignals');
  });
});

describe('understanding check protections', () => {
  const body = { checkId: 'check-1', choice: 'got_it' };

  it.each(['instructor', 'course staff'])('refuses an answer from %s', async () => {
    (requireScope as jest.Mock).mockResolvedValue({ scope, user, selected, admin: true });
    expect((await invoke(answerCheckRoute, 'POST', body))._getStatusCode()).toBe(403);
    expect(appendEvent).not.toHaveBeenCalled();
  });

  it('applies the student answer write limit before writing', async () => {
    (readState as jest.Mock).mockResolvedValue(checkedIn());
    for (let i = 0; i < 30; i += 1) {
      expect((await invoke(answerCheckRoute, 'POST', body))._getStatusCode()).toBe(200);
    }
    const refused = await invoke(answerCheckRoute, 'POST', body);
    expect(refused._getStatusCode()).toBe(429);
    expect(refused.getHeader('Retry-After')).toBe('60');
    expect(appendEvent).toHaveBeenCalledTimes(30);
    expect(appendEvent).toHaveBeenCalledWith(prisma, expect.objectContaining({
      actorId: user.id, userId: user.id, kind: 'CHECK_ANSWERED',
    }));
  });

  it('reports a session event budget refusal for an answer', async () => {
    (readState as jest.Mock).mockResolvedValue(checkedIn());
    (appendEvent as jest.Mock).mockRejectedValueOnce(new EventBudgetError('Session activity limit'));
    const refused = await invoke(answerCheckRoute, 'POST', body);
    expect(refused._getStatusCode()).toBe(429);
    expect(refused._getJSONData()).toEqual({ message: 'Session activity limit' });
  });

  it('uses trusted names and nicknames and excludes staff from the present count', async () => {
    (prisma.user.findMany as jest.Mock).mockResolvedValue([
      { ...user, name: 'Trusted Student', displayName: 'Nickname' },
      { id: 'staff', email: 'staff@bu.edu', name: 'Course Staff' },
    ]);
    (courseStaffIds as jest.Mock).mockResolvedValueOnce(new Set(['staff']));
    (readState as jest.Mock).mockResolvedValue({ ...checkedIn(), checks: [{
      checkId: 'check-1', choices: ['got_it', 'another_example'],
      openedAt: new Date(), closesAt: null, closedAt: null,
      present: [user.id, 'staff'], answers: [{ userId: user.id, choice: 'got_it' }],
    }] });
    const response = await invoke(fetchCheckRoute, 'GET');
    expect(response._getJSONData().check).toMatchObject({
      present: 1, answers: [{ name: 'Trusted Student (Nickname)' }],
    });
  });
});

describe('instructor chat', () => {
  it('requires POST and admin scope', async () => {
    expect((await invoke(sendInstructorChat, 'GET'))._getStatusCode()).toBe(405);
    (requireScope as jest.Mock).mockImplementation(async (_req, res, adminOnly) => {
      expect(adminOnly).toBe(true);
      res.status(403).json({ message: 'Instructor access required' });
      return null;
    });
    expect((await invoke(sendInstructorChat, 'POST', { message: 'Hello' }))._getStatusCode()).toBe(403);
  });
  it('requires an active class', async () => {
    (readState as jest.Mock).mockResolvedValue({ ...empty(), endedAt: new Date() });
    expect((await invoke(sendInstructorChat, 'POST', { message: 'Hi' }))._getJSONData()).toEqual({ message: 'No active class' });
  });
  it.each([null, 1, '', ' ', 'x'.repeat(1001)])('validates %s', async (message) => {
    expect((await invoke(sendInstructorChat, 'POST', { message }))._getStatusCode()).toBe(400);
    expect(appendEvent).not.toHaveBeenCalled();
  });
  it('sends without check-in and ignores caller identity fields', async () => {
    expect((await invoke(sendInstructorChat, 'POST', { message: 'Hello', anonymousName: 'Fake', fromInstructor: false }))._getStatusCode()).toBe(200);
    expect(appendEvent).toHaveBeenCalledWith(prisma, expect.objectContaining({
      kind: 'CHAT_MESSAGE', userId: null, actorId: 'student', payload: { message: 'Hello', anonymousName: 'Instructor', fromInstructor: true },
    }));
  });
  it('ignores a student attempt to impersonate an instructor', async () => {
    (readState as jest.Mock).mockResolvedValue(checkedIn());
    await invoke(sendChat, 'POST', { message: 'Hello', fromInstructor: true, anonymousName: 'Instructor' });
    expect(appendEvent).toHaveBeenCalledWith(prisma, expect.objectContaining({ payload: { message: 'Hello', anonymousName: 'Swift Panda' } }));
  });
});
