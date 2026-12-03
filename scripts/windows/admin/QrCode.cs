// A small QR code encoder (ISO/IEC 18004): byte mode, error correction level M,
// versions 1 to 10 (up to 213 bytes), which is enough for an otpauth:// link.
// Written for the Admin YOLO setup window, so the secret never has to be typed
// and never has to be saved as an image the user's account could read.

using System;
using System.Collections.Generic;
using System.Text;

namespace WebCodingHarness
{
    internal sealed class QrCode
    {
        // Level M, per version: error correction codewords per block, and the data codewords of each block.
        private static readonly int[] EccPerBlock = { 0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26 };
        private static readonly int[][] DataBlocks =
        {
            null,
            new[] { 16 }, new[] { 28 }, new[] { 44 }, new[] { 32, 32 }, new[] { 43, 43 },
            new[] { 27, 27, 27, 27 }, new[] { 31, 31, 31, 31 }, new[] { 38, 38, 39, 39 },
            new[] { 36, 36, 36, 37, 37 }, new[] { 43, 43, 43, 43, 44 },
        };
        private static readonly int[][] AlignmentCenters =
        {
            null, new int[0], new[] { 6, 18 }, new[] { 6, 22 }, new[] { 6, 26 }, new[] { 6, 30 }, new[] { 6, 34 },
            new[] { 6, 22, 38 }, new[] { 6, 24, 42 }, new[] { 6, 26, 46 }, new[] { 6, 28, 50 },
        };

        public readonly int Version;
        public readonly int Size;
        private readonly bool[,] dark;
        private readonly bool[,] reserved;

        /// <summary>Is the module at this row and column dark?</summary>
        public bool this[int row, int column] { get { return dark[row, column]; } }

        public static QrCode Encode(string text)
        {
            byte[] data = Encoding.UTF8.GetBytes(text);
            for (int version = 1; version <= 10; version++)
            {
                int capacity = 0;
                foreach (int block in DataBlocks[version]) capacity += block;
                int countBits = version <= 9 ? 8 : 16;
                if (4 + countBits + data.Length * 8 <= capacity * 8) return new QrCode(version, data, capacity, countBits);
            }
            throw new ArgumentException("Too long for a version 10 QR code.");
        }

        private QrCode(int version, byte[] data, int capacity, int countBits)
        {
            Version = version;
            Size = version * 4 + 17;
            dark = new bool[Size, Size];
            reserved = new bool[Size, Size];
            DrawFunctionPatterns();
            byte[] codewords = AddErrorCorrection(Bitstream(data, capacity, countBits));
            PlaceData(codewords);

            // Pick the mask that leaves the fewest patterns that confuse scanners.
            int best = 0;
            int bestPenalty = int.MaxValue;
            for (int mask = 0; mask < 8; mask++)
            {
                ApplyMask(mask);
                DrawFormat(mask);
                int penalty = Penalty();
                if (penalty < bestPenalty)
                {
                    best = mask;
                    bestPenalty = penalty;
                }
                ApplyMask(mask);
            }
            ApplyMask(best);
            DrawFormat(best);
        }

        // ---- data ----

        private static byte[] Bitstream(byte[] data, int capacity, int countBits)
        {
            List<bool> bits = new List<bool>();
            Append(bits, 0x4, 4); // byte mode
            Append(bits, data.Length, countBits);
            foreach (byte b in data) Append(bits, b, 8);
            Append(bits, 0, Math.Min(4, capacity * 8 - bits.Count)); // terminator
            while (bits.Count % 8 != 0) bits.Add(false);
            byte[] result = new byte[capacity];
            for (int i = 0; i < bits.Count; i++)
            {
                if (bits[i]) result[i / 8] |= (byte)(0x80 >> (i % 8));
            }
            for (int i = bits.Count / 8, pad = 0; i < capacity; i++, pad++) result[i] = (byte)(pad % 2 == 0 ? 0xEC : 0x11);
            return result;
        }

        private static void Append(List<bool> bits, int value, int count)
        {
            for (int i = count - 1; i >= 0; i--) bits.Add(((value >> i) & 1) != 0);
        }

        /// <summary>Splits the data into blocks, adds Reed-Solomon codewords to each, and interleaves them.</summary>
        private byte[] AddErrorCorrection(byte[] data)
        {
            int[] sizes = DataBlocks[Version];
            int eccLength = EccPerBlock[Version];
            byte[] divisor = ReedSolomonDivisor(eccLength);
            List<byte[]> blocks = new List<byte[]>();
            List<byte[]> eccs = new List<byte[]>();
            int offset = 0;
            foreach (int size in sizes)
            {
                byte[] block = new byte[size];
                Array.Copy(data, offset, block, 0, size);
                offset += size;
                blocks.Add(block);
                eccs.Add(ReedSolomonRemainder(block, divisor));
            }
            List<byte> result = new List<byte>();
            int longest = 0;
            foreach (int size in sizes) longest = Math.Max(longest, size);
            for (int i = 0; i < longest; i++)
            {
                foreach (byte[] block in blocks) if (i < block.Length) result.Add(block[i]);
            }
            for (int i = 0; i < eccLength; i++)
            {
                foreach (byte[] ecc in eccs) result.Add(ecc[i]);
            }
            return result.ToArray();
        }

        private static byte[] ReedSolomonDivisor(int degree)
        {
            // The generator (x - a^0)(x - a^1)...(x - a^(degree-1)), leading 1 left out, highest power first.
            byte[] result = new byte[degree];
            result[degree - 1] = 1;
            int root = 1;
            for (int i = 0; i < degree; i++)
            {
                for (int j = 0; j < degree; j++)
                {
                    result[j] = (byte)Multiply(result[j], root);
                    if (j + 1 < degree) result[j] ^= result[j + 1];
                }
                root = Multiply(root, 0x02);
            }
            return result;
        }

        private static byte[] ReedSolomonRemainder(byte[] data, byte[] divisor)
        {
            byte[] result = new byte[divisor.Length];
            foreach (byte b in data)
            {
                int factor = b ^ result[0];
                Array.Copy(result, 1, result, 0, result.Length - 1);
                result[result.Length - 1] = 0;
                for (int i = 0; i < result.Length; i++) result[i] ^= (byte)Multiply(divisor[i], factor);
            }
            return result;
        }

        /// <summary>Multiplication in GF(2^8) modulo x^8 + x^4 + x^3 + x^2 + 1.</summary>
        private static int Multiply(int x, int y)
        {
            int product = 0;
            for (int i = 7; i >= 0; i--)
            {
                product = (product << 1) ^ ((product >> 7) * 0x11D);
                product ^= ((y >> i) & 1) * x;
            }
            return product & 0xFF;
        }

        // ---- the fixed patterns ----

        private void Set(int row, int column, bool isDark)
        {
            dark[row, column] = isDark;
            reserved[row, column] = true;
        }

        private void DrawFunctionPatterns()
        {
            for (int i = 0; i < Size; i++)
            {
                Set(6, i, i % 2 == 0);
                Set(i, 6, i % 2 == 0);
            }
            DrawFinder(3, 3);
            DrawFinder(3, Size - 4);
            DrawFinder(Size - 4, 3);
            int[] centers = AlignmentCenters[Version];
            for (int a = 0; a < centers.Length; a++)
            {
                for (int b = 0; b < centers.Length; b++)
                {
                    bool nearFinder = (a == 0 && b == 0) || (a == 0 && b == centers.Length - 1) || (a == centers.Length - 1 && b == 0);
                    if (!nearFinder) DrawAlignment(centers[a], centers[b]);
                }
            }
            DrawFormat(0); // reserves the format areas; drawn for real once the mask is chosen
            DrawVersion();
        }

        private void DrawFinder(int centerRow, int centerColumn)
        {
            for (int dr = -4; dr <= 4; dr++)
            {
                for (int dc = -4; dc <= 4; dc++)
                {
                    int row = centerRow + dr;
                    int column = centerColumn + dc;
                    if (row < 0 || row >= Size || column < 0 || column >= Size) continue;
                    int distance = Math.Max(Math.Abs(dr), Math.Abs(dc));
                    Set(row, column, distance != 2 && distance != 4);
                }
            }
        }

        private void DrawAlignment(int centerRow, int centerColumn)
        {
            for (int dr = -2; dr <= 2; dr++)
            {
                for (int dc = -2; dc <= 2; dc++)
                {
                    Set(centerRow + dr, centerColumn + dc, Math.Max(Math.Abs(dr), Math.Abs(dc)) != 1);
                }
            }
        }

        /// <summary>Level M (bits 00) and the mask, with their BCH check bits, in both copies.</summary>
        private void DrawFormat(int mask)
        {
            int data = (0 << 3) | mask;
            int remainder = data;
            for (int i = 0; i < 10; i++) remainder = (remainder << 1) ^ ((remainder >> 9) * 0x537);
            int bits = ((data << 10) | remainder) ^ 0x5412;
            // Around the top-left finder: bits 0-7 down column 8 (skipping the timing row), bits 8-14 along row 8.
            for (int i = 0; i <= 5; i++) Set(i, 8, Bit(bits, i));
            Set(7, 8, Bit(bits, 6));
            Set(8, 8, Bit(bits, 7));
            Set(8, 7, Bit(bits, 8));
            for (int i = 9; i < 15; i++) Set(8, 14 - i, Bit(bits, i));
            // The second copy: bits 0-7 along row 8 from the right, bits 8-14 up column 8 from the bottom.
            for (int i = 0; i < 8; i++) Set(8, Size - 1 - i, Bit(bits, i));
            for (int i = 8; i < 15; i++) Set(Size - 15 + i, 8, Bit(bits, i));
            Set(Size - 8, 8, true); // the module that is always dark
        }

        private void DrawVersion()
        {
            if (Version < 7) return;
            int remainder = Version;
            for (int i = 0; i < 12; i++) remainder = (remainder << 1) ^ ((remainder >> 11) * 0x1F25);
            int bits = (Version << 12) | remainder;
            for (int i = 0; i < 18; i++)
            {
                bool bit = Bit(bits, i);
                int a = Size - 11 + i % 3;
                int b = i / 3;
                Set(b, a, bit);
                Set(a, b, bit);
            }
        }

        private static bool Bit(int value, int index)
        {
            return ((value >> index) & 1) != 0;
        }

        // ---- data placement and masks ----

        /// <summary>Two columns at a time from the right, zigzagging up and down, around the fixed patterns.</summary>
        private void PlaceData(byte[] codewords)
        {
            int index = 0;
            int total = codewords.Length * 8;
            for (int right = Size - 1; right >= 1; right -= 2)
            {
                if (right == 6) right = 5;
                bool upward = ((right + 1) & 2) == 0;
                for (int step = 0; step < Size; step++)
                {
                    int row = upward ? Size - 1 - step : step;
                    for (int j = 0; j < 2; j++)
                    {
                        int column = right - j;
                        if (reserved[row, column]) continue;
                        if (index < total)
                        {
                            dark[row, column] = ((codewords[index >> 3] >> (7 - (index & 7))) & 1) != 0;
                            index++;
                        }
                    }
                }
            }
        }

        private void ApplyMask(int mask)
        {
            for (int row = 0; row < Size; row++)
            {
                for (int column = 0; column < Size; column++)
                {
                    if (reserved[row, column]) continue;
                    bool flip;
                    switch (mask)
                    {
                        case 0: flip = (row + column) % 2 == 0; break;
                        case 1: flip = row % 2 == 0; break;
                        case 2: flip = column % 3 == 0; break;
                        case 3: flip = (row + column) % 3 == 0; break;
                        case 4: flip = (row / 2 + column / 3) % 2 == 0; break;
                        case 5: flip = row * column % 2 + row * column % 3 == 0; break;
                        case 6: flip = (row * column % 2 + row * column % 3) % 2 == 0; break;
                        default: flip = ((row + column) % 2 + row * column % 3) % 2 == 0; break;
                    }
                    if (flip) dark[row, column] = !dark[row, column];
                }
            }
        }

        private int Penalty()
        {
            int penalty = 0;
            for (int pass = 0; pass < 2; pass++)
            {
                for (int a = 0; a < Size; a++)
                {
                    int run = 1;
                    int window = 0;
                    for (int b = 0; b < Size; b++)
                    {
                        bool current = pass == 0 ? dark[a, b] : dark[b, a];
                        if (b > 0)
                        {
                            bool previous = pass == 0 ? dark[a, b - 1] : dark[b - 1, a];
                            if (current == previous)
                            {
                                run++;
                                if (run == 5) penalty += 3;
                                else if (run > 5) penalty += 1;
                            }
                            else
                            {
                                run = 1;
                            }
                        }
                        // Finder-like 1:1:3:1:1 with four light modules on one side.
                        window = ((window << 1) | (current ? 1 : 0)) & 0x7FF;
                        if (b >= 10 && (window == 0x5D0 || window == 0x05D)) penalty += 40;
                    }
                }
            }
            int darkCount = 0;
            for (int row = 0; row < Size; row++)
            {
                for (int column = 0; column < Size; column++)
                {
                    if (dark[row, column]) darkCount++;
                    if (row + 1 < Size && column + 1 < Size)
                    {
                        bool c = dark[row, column];
                        if (c == dark[row + 1, column] && c == dark[row, column + 1] && c == dark[row + 1, column + 1]) penalty += 3;
                    }
                }
            }
            int total = Size * Size;
            int deviation = Math.Abs(darkCount * 20 - total * 10);
            penalty += (deviation + total - 1) / total * 10 - 10 > 0 ? ((deviation + total - 1) / total - 1) * 10 : 0;
            return penalty;
        }
    }
}
