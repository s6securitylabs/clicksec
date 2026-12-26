jest.mock('node:fs/promises', () => ({
  rename: jest.fn(),
  unlink: jest.fn(),
  writeFile: jest.fn(),
}));

import { rename, unlink, writeFile } from 'node:fs/promises';

import { writeGeneratedFile } from '@/pipelines/renderStandalone';

const mockedRename = jest.mocked(rename);
const mockedUnlink = jest.mocked(unlink);
const mockedWriteFile = jest.mocked(writeFile);

describe('standalone generated-file writer', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedRename.mockResolvedValue();
    mockedUnlink.mockResolvedValue();
    mockedWriteFile.mockResolvedValue();
  });

  it('writes beside the destination and atomically renames the complete file', async () => {
    await writeGeneratedFile(
      '/tmp/clicksec-atomic-writer',
      'config.pipeline.yaml',
      { receivers: {} },
    );

    const temporary = mockedWriteFile.mock.calls[0][0].toString();
    expect(temporary).toMatch(
      /^\/tmp\/clicksec-atomic-writer\/\.config\.pipeline\.yaml\.\d+\..+\.tmp$/,
    );
    expect(mockedWriteFile).toHaveBeenCalledWith(
      temporary,
      expect.stringContaining('receivers:'),
      { encoding: 'utf8', flag: 'wx' },
    );
    expect(mockedRename).toHaveBeenCalledWith(
      temporary,
      '/tmp/clicksec-atomic-writer/config.pipeline.yaml',
    );
    expect(mockedWriteFile.mock.invocationCallOrder[0]).toBeLessThan(
      mockedRename.mock.invocationCallOrder[0],
    );
    expect(mockedUnlink).not.toHaveBeenCalled();
  });

  it('removes the temporary file when replacement fails', async () => {
    mockedRename.mockRejectedValueOnce(new Error('rename failed'));

    await expect(
      writeGeneratedFile(
        '/tmp/clicksec-atomic-writer',
        'config.pipeline.yaml',
        { receivers: {} },
      ),
    ).rejects.toThrow('rename failed');

    const temporary = mockedWriteFile.mock.calls[0][0].toString();
    expect(mockedUnlink).toHaveBeenCalledWith(temporary);
  });
});
