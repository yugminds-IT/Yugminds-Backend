-- Tutor desk: course tutors, tutor time off, lesson Q&A.
ALTER TABLE "AcademyCourse" ADD COLUMN "tutorIds" TEXT[] DEFAULT ARRAY[]::TEXT[];

CREATE TABLE "AcademyTutorTimeOff" (
    "id" TEXT NOT NULL,
    "tutorId" TEXT NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AcademyTutorTimeOff_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "AcademyTutorTimeOff_tutorId_startsAt_idx" ON "AcademyTutorTimeOff"("tutorId", "startsAt");
ALTER TABLE "AcademyTutorTimeOff" ADD CONSTRAINT "AcademyTutorTimeOff_tutorId_fkey" FOREIGN KEY ("tutorId") REFERENCES "AcademyTutorProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "AcademyLessonQuestion" (
    "id" TEXT NOT NULL,
    "lessonId" TEXT NOT NULL,
    "courseId" TEXT NOT NULL,
    "learnerId" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "answer" TEXT,
    "answererId" TEXT,
    "answeredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AcademyLessonQuestion_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "AcademyLessonQuestion_courseId_answeredAt_idx" ON "AcademyLessonQuestion"("courseId", "answeredAt");
CREATE INDEX "AcademyLessonQuestion_learnerId_idx" ON "AcademyLessonQuestion"("learnerId");
