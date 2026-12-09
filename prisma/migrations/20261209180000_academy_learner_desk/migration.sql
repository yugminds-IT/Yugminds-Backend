-- AlterTable
ALTER TABLE "AcademyBooking" ADD COLUMN     "feedback" TEXT,
ADD COLUMN     "ratedAt" TIMESTAMP(3),
ADD COLUMN     "rating" INTEGER;

-- CreateTable
CREATE TABLE "AcademyHelpTicket" (
    "id" TEXT NOT NULL,
    "learnerId" TEXT NOT NULL,
    "topic" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AcademyHelpTicket_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AcademyHelpMessage" (
    "id" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "fromTeam" BOOLEAN NOT NULL,
    "body" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AcademyHelpMessage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AcademyHelpTicket_status_updatedAt_idx" ON "AcademyHelpTicket"("status", "updatedAt");

-- CreateIndex
CREATE INDEX "AcademyHelpTicket_learnerId_idx" ON "AcademyHelpTicket"("learnerId");

-- CreateIndex
CREATE INDEX "AcademyHelpMessage_ticketId_createdAt_idx" ON "AcademyHelpMessage"("ticketId", "createdAt");

-- AddForeignKey
ALTER TABLE "AcademyHelpMessage" ADD CONSTRAINT "AcademyHelpMessage_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "AcademyHelpTicket"("id") ON DELETE CASCADE ON UPDATE CASCADE;

