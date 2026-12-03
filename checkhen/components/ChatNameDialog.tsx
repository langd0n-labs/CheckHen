import { useEffect, useState } from 'react';
import { Eye } from 'lucide-react';
import { Alert, Button, Group, Modal, Stack, TextInput } from '@mantine/core';
import { scopedFetch as fetch } from '@/lib/scoped-fetch';

/** Lets a student choose the chat name the class sees. */
export function ChatNameDialog({
  opened,
  currentName,
  onClose,
  onChanged,
}: {
  opened: boolean;
  currentName: string;
  onClose: () => void;
  onChanged: (name: string) => void;
}) {
  const [name, setName] = useState(currentName);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (opened) {
      setName(currentName);
      setError(null);
    }
  }, [opened, currentName]);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const response = await fetch('/api/student/set-chat-name', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(data.message || 'Could not change your chat name. Try again.');
        return;
      }
      onChanged(data.anonymousName);
      onClose();
    } catch {
      setError('Could not reach CheckHen. Try again.');
    } finally {
      setSaving(false);
    }
  };

  const unchanged = name.trim() === currentName;
  return (
    <Modal opened={opened} onClose={onClose} title="Change your chat name" centered>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!unchanged && name.trim()) {
            save();
          }
        }}
      >
        <Stack gap="md">
          <Alert color="yellow" icon={<Eye size={18} />} title="Who sees this name">
            Everyone in this class sees your chat name next to your messages. Your instructor also
            sees who you are. Choose a name you are comfortable with them seeing.
          </Alert>
          <TextInput
            label="Chat name"
            description="Your name stays for this course's later classes too, unless someone there already has it."
            value={name}
            onChange={(event) => setName(event.currentTarget.value)}
            error={error}
            data-autofocus
          />
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose} mih={44}>
              Cancel
            </Button>
            <Button type="submit" loading={saving} disabled={unchanged || !name.trim()} mih={44}>
              Save name
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}
